/**
 * A member's right in a room is their right in the GROUP.
 *
 * A room is its own CHANNEL conversation, governed by its group. Its own
 * participant row says the member is in the room and nothing about a right: the
 * right is read from the GROUP's row, accepted and current, by the server's
 * IsAdmin (executed in is-admin-sql) and, here, by the client's mirror
 * `getEffectiveRole` on real local SQLite — so a member demoted in the group
 * loses the admin controls of every room at once, however old the room row's
 * role. Room rows are written MEMBER (the server's room-create and
 * MirrorIntoRooms; the creator's local row here), so there is no second fact
 * about the right to go stale.
 *
 * RULE FOR THIS FILE: every assertion traces to that — the group's row decides.
 */
jest.mock("@/state/stores/authStore", () => ({
  authStore: { getState: () => ({ userId: "owner" }) },
}));

import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { createGroupRoom } from "@/core/use-cases/groups";
import {
  applyParticipantUpserted,
  applyParticipantRemoved,
} from "@/infrastructure/sync/applyHandlers/groupsRooms";
import { GroupDepartureOwedRepository } from "@/data/repositories/GroupDepartureOwedRepository";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const GROUP = "group-1";
const ROOM = "room-conv-1";
const TS = "2026-10-28T10:00:00.000Z";

let f: LocalDbFixture;

beforeEach(async () => {
  f = await makeLocalDb();
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
       VALUES (?, 'GROUP', 'ACTIVE', 'owner', 't', 't', 'archive'), (?, 'CHANNEL', 'ACTIVE', 'owner', 't', 't', 'archive')`,
    )
    .run(GROUP, ROOM);
  f.raw
    .prepare(
      `INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
       VALUES ('r1', ?, ?, 'one', 'owner', 't')`,
    )
    .run(ROOM, GROUP);
});
afterEach(async () => {
  await f.close();
});

const participants = () => new ConversationParticipantRepository(f.db as never);

const seed = (
  conv: string,
  user: string,
  role: string,
  status: string | null = "ACCEPTED",
  leftAt: string | null = null,
  seq = 1,
) =>
  f.raw
    .prepare(
      `INSERT INTO conversation_participants
         (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status, server_seq)
       VALUES (?, ?, ?, ?, 't', ?, ?, ?)`,
    )
    .run(`${conv}:${user}`, conv, user, role, leftAt, status, seq);

const roleOf = (conv: string, user: string) => participants().getEffectiveRole(conv, user);

describe("getEffectiveRole reads the group's row for a room, and only that", () => {
  it("a member demoted in the group has no right in the room, whatever an old room row says", async () => {
    seed(GROUP, "demoted", "MEMBER");
    seed(ROOM, "demoted", "ADMIN");

    expect(await roleOf(ROOM, "demoted")).toBe("MEMBER");
  });

  it("an ADMIN of the group is its room's admin though the room row says MEMBER", async () => {
    seed(GROUP, "admin", "ADMIN");
    seed(ROOM, "admin", "MEMBER");

    expect(await roleOf(ROOM, "admin")).toBe("ADMIN");
  });

  it("an ADMIN of the group with no row in the room is still its admin", async () => {
    seed(GROUP, "admin", "ADMIN");

    expect(await roleOf(ROOM, "admin")).toBe("ADMIN");
  });

  it("the OWNER of the group is OWNER in its room", async () => {
    seed(GROUP, "boss", "OWNER");
    seed(ROOM, "boss", "MEMBER");

    expect(await roleOf(ROOM, "boss")).toBe("OWNER");
  });

  it("a PENDING group row holds no right in the room, and neither does one that left", async () => {
    seed(GROUP, "pending", "ADMIN", "PENDING");
    seed(ROOM, "pending", "ADMIN");
    seed(GROUP, "gone", "ADMIN", "ACCEPTED", TS);
    seed(ROOM, "gone", "ADMIN");

    expect(await roleOf(ROOM, "pending")).toBeNull();
    expect(await roleOf(ROOM, "gone")).toBeNull();
  });

  it("a conversation that is no room is read from its own row", async () => {
    seed(GROUP, "admin", "ADMIN");

    expect(await roleOf(GROUP, "admin")).toBe("ADMIN");
  });

  it("a demotion the server announces on the group takes the admin controls out of the room, the room row untouched", async () => {
    seed(GROUP, "admin", "ADMIN", "ACCEPTED", null, 3);
    seed(ROOM, "admin", "ADMIN");
    expect(await roleOf(ROOM, "admin")).toBe("ADMIN");

    await f.db.runInTransaction(tx =>
      applyParticipantUpserted({
        participantRepo: participants(),
        userRepo: { upsertFromSync: async () => undefined },
        enqueueKeyReconcile: () => undefined,
        noteConversationAuthorized: () => undefined,
        selfUserId: () => "someone-else",
      } as never)(
        {
          participant_id: `${GROUP}:admin`,
          conversation_id: GROUP,
          user_id: "admin",
          role: "MEMBER",
          acceptance_status: "ACCEPTED",
          joined_at: "t",
          server_seq: 10,
        },
        tx,
        { seq: 10, topic: `conversation/${GROUP}` } as never,
      ),
    );

    expect(await roleOf(ROOM, "admin")).toBe("MEMBER");
    expect(
      f.raw
        .prepare(
          `SELECT role FROM conversation_participants WHERE conversation_id = ? AND user_id = 'admin'`,
        )
        .get(ROOM),
    ).toEqual({ role: "ADMIN" });
  });

  it("an admin who leaves the group has no right in its rooms from that moment", async () => {
    seed(GROUP, "admin", "ADMIN", "ACCEPTED", null, 3);
    seed(ROOM, "admin", "ADMIN");

    await f.db.runInTransaction(tx =>
      applyParticipantRemoved({
        participantRepo: participants(),
        departureOwed: new GroupDepartureOwedRepository(f.db as never),
        selfUserId: () => "me",
      } as never)({ conversation_id: GROUP, user_id: "admin", left_at: TS, server_seq: 10 }, tx, {
        seq: 10,
        topic: `conversation/${GROUP}`,
      } as never),
    );

    expect(await roleOf(ROOM, "admin")).toBeNull();
  });
});

describe("the creator's own row in a room they create carries no right", () => {
  it("createGroupRoom writes it MEMBER, though the creator is the group's OWNER", async () => {
    seed(GROUP, "owner", "OWNER");
    const deps = {
      db: f.db,
      conversationRepo: new ConversationRepository(f.db as never),
      participantRepo: participants(),
      roomRepo: { insertLocal: async () => undefined },
      outbox: new OutboxRepository(f.db as never, "owner"),
    } as never;

    const { conversationId } = await createGroupRoom(
      { parentGroupId: GROUP, adminUserId: "owner", name: "new room" },
      deps,
    );

    expect(
      f.raw
        .prepare(
          `SELECT role FROM conversation_participants WHERE conversation_id = ? AND user_id = 'owner'`,
        )
        .get(conversationId),
    ).toEqual({ role: "MEMBER" });
  });
});
