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
const mockCreatePrivateRoom = jest.fn(async () => ({ roomId: "p-room", conversationId: "p-conv" }));
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("@/core/use-cases/groups/privateGroupFlows", () => ({
  ...jest.requireActual("@/core/use-cases/groups/privateGroupFlows"),
  updatePrivateRoom: (...args: unknown[]) => mockUpdatePrivateRoom(...(args as [])),
  createPrivateRoom: (...args: unknown[]) => mockCreatePrivateRoom(...(args as [])),
}));
jest.mock("@/core/use-cases/groups/groupFlowsRuntime", () => ({ groupFlowsOf: () => ({}) }));

import { composerSlot, mayPostInRoom, postingAdminsOnlyOnCreate } from "@/shared/roomPosting";
import { createGroupRoom, updateGroupRoom } from "@/core/use-cases/groups";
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

describe("what sits in the composer's slot", () => {
  test.each([
    ["a member in a read-only room", false, true, false, "readOnlyBar"],
    ["an owner or admin (or any open room)", true, true, false, "composer"],
    ["a member in a read-only room, also suspended or blocked", false, true, true, "composer"],
    ["anyone else closed out", true, true, true, "composer"],
    // The role is read after the screen opens: until then an owner or admin is
    // not a member, and the bar would flash for them.
    ["a read-only room, role not known yet", false, false, false, "composer"],
    ["a read-only room, role not known yet, otherwise closed", false, false, true, "composer"],
  ] as const)("%s", (_name, mayPostHere, roleKnown, otherwiseClosed, slot) => {
    // MUTATION: the bar shown over a suspension or a block — the reason the
    // composer names is lost.
    // MUTATION: the bar never shown — a member meets a disabled field and buttons.
    // MUTATION: an unknown role taken as a member's — the bar flashes for an admin.
    expect(composerSlot({ mayPostHere, roleKnown, otherwiseClosed })).toBe(slot);
  });
});

describe("a room is created read only only where the switch is offered", () => {
  test.each([
    [true, true, 1],
    [true, false, 0],
    // A switch left on from before, where it is not offered, sends nothing on.
    [false, true, 0],
    [false, false, 0],
  ] as const)("offered %s, on %s → %s", (offered, on, flag) => {
    expect(postingAdminsOnlyOnCreate(offered, on)).toBe(flag);
  });
});

describe("the switch is a public group's", () => {
  let f: LocalDbFixture;
  beforeEach(async () => {
    f = await makeLocalDb();
    mockUpdatePrivateRoom.mockClear();
    mockCreatePrivateRoom.mockClear();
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
  const create = (postingAdminsOnly?: 0 | 1) =>
    createGroupRoom(
      { parentGroupId: "g-1", adminUserId: "me", name: "News", postingAdminsOnly },
      deps() as never,
    );
  const createdRoom = (roomId: string) =>
    f.raw.prepare(`SELECT posting_admins_only FROM group_rooms WHERE room_id = ?`).get(roomId) as {
      posting_admins_only: number;
    };
  const createPayload = () => {
    const row = f.raw.prepare(`SELECT payload FROM outbox WHERE op = 'room.create'`).get() as {
      payload: string;
    };
    return JSON.parse(row.payload) as Record<string, unknown>;
  };

  test("a public group's room is born read only: its own row and the create agree at once", async () => {
    seed("archive");

    const { roomId } = await create(1);

    // MUTATION: the flag left out of the local row — the creator's phone shows
    // members a composer the server will refuse.
    expect(createdRoom(roomId)).toEqual({ posting_admins_only: 1 });
    // MUTATION: the flag left out of the payload (or sent as an update after
    // it) — the room is born open on the server, and a member posts in between.
    expect(createPayload()).toMatchObject({ room_id: roomId, posting_admins_only: 1 });
    expect(
      (f.raw.prepare(`SELECT op FROM outbox`).all() as { op: string }[]).map(r => r.op),
    ).toEqual(["room.create"]);
  });

  test("a room is born open unless asked", async () => {
    seed("archive");

    const { roomId } = await create();

    expect(createdRoom(roomId)).toEqual({ posting_admins_only: 0 });
    expect(createPayload()).toMatchObject({ posting_admins_only: 0 });
  });

  test("a private group's room refuses it by name, and no room is made", async () => {
    seed("sender-keys");

    // MUTATION: the flag dropped and the room created open.
    await expect(create(1)).rejects.toMatchObject({
      name: "DomainError",
      code: "ROOM_READ_ONLY_PUBLIC_GROUPS_ONLY",
    });
    expect(mockCreatePrivateRoom).not.toHaveBeenCalled();

    await create();
    expect(mockCreatePrivateRoom).toHaveBeenCalledTimes(1);
  });
});
