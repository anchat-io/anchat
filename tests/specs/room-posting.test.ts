/**
 * Who may post in a room (`mayPostInRoom`), and who may set it.
 *
 * A read-only room is posted in by its GROUP's owner and admins; a role not
 * known yet is no right; no room (General, a DM) and a room open to members
 * post as before. The switch is a public group's: a private group's room
 * refuses it by name — its rooms are the signed group state, which holds no
 * posting rule — and never drops it to apply the rest.
 */
const mockUpdatePrivateRoom = jest.fn(async () => undefined);
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("@/core/use-cases/groups/privateGroupFlows", () => ({
  ...jest.requireActual("@/core/use-cases/groups/privateGroupFlows"),
  updatePrivateRoom: (...args: unknown[]) => mockUpdatePrivateRoom(...(args as [])),
}));
jest.mock("@/core/use-cases/groups/groupFlowsRuntime", () => ({ groupFlowsOf: () => ({}) }));

import { mayPostInRoom } from "@/shared/roomPosting";
import { updateGroupRoom } from "@/core/use-cases/groups";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import {
  ConversationParticipantRepository,
  GroupRoomRepository,
} from "@/data/repositories/ParticipantRoomRepositories";
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";

describe("mayPostInRoom", () => {
  const closed = { posting_admins_only: 1 };
  const open = { posting_admins_only: 0 };

  test.each([
    ["General (no room)", null, "MEMBER", true],
    ["General, role unknown", null, undefined, true],
    ["an open room, a member", open, "MEMBER", true],
    ["an open room, role unknown", open, undefined, true],
    ["a read-only room, the owner", closed, "OWNER", true],
    ["a read-only room, an admin", closed, "ADMIN", true],
    ["a read-only room, a member", closed, "MEMBER", false],
    ["a read-only room, role not known yet", closed, undefined, false],
    ["a read-only room, no role", closed, null, false],
  ])("%s", (_name, room, role, may) => {
    // MUTATION: an unknown role taken as a right — a member sees the composer
    // flash open in a read-only room.
    // MUTATION: the flag not read — every member is closed out of every room.
    expect(mayPostInRoom(room, role)).toBe(may);
  });
});

describe("the switch is a public group's", () => {
  let f: LocalDbFixture;
  beforeEach(async () => {
    f = await makeLocalDb();
    mockUpdatePrivateRoom.mockClear();
  });
  afterEach(() => f.close());

  const seed = (cryptoModel: string) =>
    f.raw.exec(`
      INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
      VALUES ('g-1', 'GROUP', 'ACTIVE', 'me', 't', 't', '${cryptoModel}'),
             ('rc-1', 'CHANNEL', 'ACTIVE', 'me', 't', 't', '${cryptoModel}');
      INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
      VALUES ('g-1:me', 'g-1', 'me', 'OWNER', 't', 'ACCEPTED');
      INSERT INTO group_rooms (room_id, parent_group_id, conversation_id, name, sort_order, is_default,
                               created_by, created_at, client_status, server_seq)
      VALUES ('room-1', 'g-1', 'rc-1', 'Announcements', 0, 0, 'me', 't', 'SYNCED', 4);`);
  const deps = () => ({
    db: f.db as never,
    participantRepo: new ConversationParticipantRepository(f.db as never),
    conversationRepo: new ConversationRepository(f.db as never),
    roomRepo: new GroupRoomRepository(f.db as never),
    outbox: new OutboxRepository(f.db as never, "me"),
  });
  const update = (changes: Record<string, unknown>) =>
    updateGroupRoom(
      { roomId: "room-1", parentGroupId: "g-1", adminUserId: "me", changes: changes as never },
      deps() as never,
    );

  test("a private group's room refuses it by name, and nothing of the edit is applied", async () => {
    seed("sender-keys");

    // MUTATION: the flag passed on to updatePrivateRoom — dropped there, the
    // rename applied, and the owner told nothing.
    await expect(update({ name: "News", posting_admins_only: 1 })).rejects.toMatchObject({
      name: "DomainError",
      code: "ROOM_READ_ONLY_PUBLIC_GROUPS_ONLY",
    });
    expect(mockUpdatePrivateRoom).not.toHaveBeenCalled();

    // A rename alone still goes the private way.
    await update({ name: "News" });
    expect(mockUpdatePrivateRoom).toHaveBeenCalledTimes(1);
  });

  test("a public group's room takes it: written here and queued", async () => {
    seed("archive");

    await update({ posting_admins_only: 1 });

    expect(
      f.raw
        .prepare(
          `SELECT posting_admins_only, client_status FROM group_rooms WHERE room_id = 'room-1'`,
        )
        .get(),
    ).toEqual({ posting_admins_only: 1, client_status: "PENDING" });
    const row = f.raw.prepare(`SELECT op, payload FROM outbox`).get() as {
      op: string;
      payload: string;
    };
    expect(row.op).toBe("room.update");
    expect(JSON.parse(row.payload)).toMatchObject({
      room_id: "room-1",
      changes: { posting_admins_only: 1 },
    });
  });
});
