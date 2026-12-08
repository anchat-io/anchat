/**
 * Who may post in a room reaches every writer of the room's row on this
 * device, and comes back when the server refuses this device's change of it.
 * Through the real apply handlers, the snapshot writer and the repositories,
 * on real SQLite.
 *
 *   - the live apply, the snapshot writer and the tombstone's restore all
 *     carry `posting_admins_only`; a copy without the key (written before the
 *     server carried it) is 0;
 *   - a room kept in a tombstone by a build before the column comes back, open;
 *   - a refused room edit's restore, handed back at the seq the row already
 *     stands at (the parent topic's tip), puts the server's value back; an own
 *     edit still on its way is laid back over a copy at that seq.
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { applyBackfillPage, newHeldRows } from "@/infrastructure/sync/backfillSnapshot";
import {
  ConversationParticipantRepository,
  GroupRoomRepository,
} from "@/data/repositories/ParticipantRoomRepositories";
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { updateGroupRoom } from "@/core/use-cases/groups";
import { applyRoomUpdated } from "@/infrastructure/sync/applyHandlers/groupsRooms";

const ME = "me";
const GROUP = "g1";
const ROOM = "room-1";
const ROOM_CONV = "rc1";
const T0 = "2026-10-02T10:00:00.000Z";

let f: LocalDbFixture;

beforeEach(async () => {
  f = await makeLocalDb();
  f.raw.exec(`
    INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
    VALUES ('${GROUP}', 'GROUP', 'ACTIVE', '${ME}', 't', 't', 'archive'),
           ('${ROOM_CONV}', 'CHANNEL', 'ACTIVE', '${ME}', 't', 't', 'archive');
    INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
    VALUES ('${GROUP}:${ME}', '${GROUP}', '${ME}', 'OWNER', 't', 'ACCEPTED');`);
});
afterEach(() => f.close());

const roomRepo = () => new GroupRoomRepository(f.db as never);
const deps = () =>
  ({
    roomRepo: roomRepo(),
    conversationRepo: new ConversationRepository(f.db as never),
    participantRepo: new ConversationParticipantRepository(f.db as never),
    selfUserId: () => ME,
    noteConversationAuthorized: () => undefined,
    enqueueKeyReconcile: () => undefined,
  }) as never;

/** The room as the server's RoomJSON builds it, at `seq`; `flag` undefined leaves the key out. */
function roomData(seq: number, flag: number | undefined, name = "Announcements") {
  return {
    room_id: ROOM,
    parent_group_id: GROUP,
    conversation_id: ROOM_CONV,
    name,
    emoji: null,
    description: null,
    sort_order: 0,
    is_default: 0,
    ...(flag === undefined ? {} : { posting_admins_only: flag }),
    created_by: ME,
    created_at: T0,
    server_seq: seq,
  };
}
const parent = (seq: number) =>
  ({ topic: `conversation/${GROUP}`, seq, type: "room.updated" }) as never;
const updated = (seq: number, flag: number | undefined, name?: string) =>
  f.db.runInTransaction(tx => applyRoomUpdated(deps())(roomData(seq, flag, name), tx, parent(seq)));
const room = () =>
  f.raw
    .prepare(
      `SELECT name, posting_admins_only, client_status, server_seq FROM group_rooms WHERE room_id = ?`,
    )
    .get(ROOM) as
    | { name: string; posting_admins_only: number; client_status: string; server_seq: number }
    | undefined;

describe("every writer of the room's row carries who may post", () => {
  test("the live apply writes it, and a copy without the key is open", async () => {
    await updated(10, 1);
    expect(room()?.posting_admins_only).toBe(1);

    // MUTATION: toRoomRow without the key — the composer never closes.
    await updated(11, undefined);
    expect(room()?.posting_admins_only).toBe(0);
  });

  test("the snapshot writer writes it", async () => {
    const anything = (): unknown =>
      new Proxy(
        {},
        {
          get: (_t, key) =>
            key === "then" ? undefined : async () => (String(key).startsWith("list") ? [] : null),
        },
      );
    const infra = new Proxy(
      {
        db: f.db,
        emitter: { emit: () => undefined, emitImmediate: () => undefined },
      } as Record<string, unknown>,
      { get: (t, key: string) => (key in t ? t[key] : anything()) },
    );

    await applyBackfillPage(
      { cursor: 1, group_rooms: [roomData(10, 1)] } as never,
      infra as never,
      ME,
      new Date().toISOString(),
      newHeldRows(),
    );

    // MUTATION: the snapshot writer left as it was — a new phone shows a member
    // the composer in a read-only room.
    expect(room()?.posting_admins_only).toBe(1);
  });

  test("a refused delete puts the room back read only, as it stood", async () => {
    await updated(10, 1);
    await f.db.runInTransaction(tx => roomRepo().deleteLocal(ROOM, GROUP, tx));

    const restored = await f.db.runInTransaction(tx => roomRepo().restoreRefusedDelete(ROOM, tx));

    // MUTATION: the tombstone's copy without the key — the room comes back open.
    expect(restored).toBe(true);
    expect(room()?.posting_admins_only).toBe(1);
  });

  test("a room kept in a tombstone by a build before the column comes back, open", async () => {
    // A copy as such a build kept it: every key but the posting rule.
    f.raw
      .prepare(
        `INSERT INTO group_room_tombstones (room_id, parent_group_id, server_seq, deleted_at, conversation_id, local_row)
         VALUES (?, ?, 10, ?, ?, json_object('room_id', ?, 'conversation_id', ?, 'parent_group_id', ?,
           'name', 'Announcements', 'description', NULL, 'emoji', NULL, 'is_default', 0, 'sort_order', 0,
           'created_by', ?, 'created_at', ?, 'client_status', 'SYNCED', 'server_seq', 10))`,
      )
      .run(ROOM, GROUP, T0, ROOM_CONV, ROOM, ROOM_CONV, GROUP, ME, T0);

    const restored = await f.db.runInTransaction(tx => roomRepo().restoreRefusedDelete(ROOM, tx));

    // MUTATION: no COALESCE — NULL into a NOT NULL column, and the OR IGNORE
    // drops the room silently.
    expect(restored).toBe(true);
    expect(room()).toMatchObject({ name: "Announcements", posting_admins_only: 0, server_seq: 10 });
  });
});

describe("a refused change of who may post comes back", () => {
  const close = () =>
    updateGroupRoom(
      {
        roomId: ROOM,
        parentGroupId: GROUP,
        adminUserId: ME,
        changes: { posting_admins_only: 1 },
      },
      {
        db: f.db as never,
        participantRepo: new ConversationParticipantRepository(f.db as never),
        conversationRepo: new ConversationRepository(f.db as never),
        roomRepo: roomRepo(),
        outbox: new OutboxRepository(f.db as never, ME),
      } as never,
    );
  const refuse = () =>
    f.raw.exec(`UPDATE outbox SET status = 'FAILED', terminal = 1 WHERE op = 'room.update'`);

  test("at the seq the row already stands at, the server's value is put back", async () => {
    // The room's last event is the parent topic's tip: the row stands at 41.
    await updated(41, 0);
    await close();
    expect(room()).toMatchObject({
      posting_admins_only: 1,
      client_status: "PENDING",
      server_seq: 41,
    });

    // Refused (a demotion since): the flusher marks the row refused, then
    // applies the refusal's restore — the room as the server holds it, at the tip.
    refuse();
    await updated(41, 0);

    // MUTATION: the upsert's strict `>` — a restore at the row's own seq writes
    // nothing, and this phone keeps the composer closed for good.
    expect(room()).toMatchObject({
      posting_admins_only: 0,
      client_status: "SYNCED",
      server_seq: 41,
    });
  });

  test("an own change still on its way is laid back over a copy at the row's seq", async () => {
    await updated(41, 0);
    await close();

    // The same event delivered again from the member's feed while the change
    // is in flight.
    await updated(41, 0, "Announcements");

    // MUTATION: no pending change laid back — the switch flips back open until
    // the change's own echo.
    expect(room()).toMatchObject({ posting_admins_only: 1, client_status: "PENDING" });
  });

  test("an older copy still changes nothing", async () => {
    await updated(41, 1);
    await updated(40, 0);

    expect(room()).toMatchObject({ posting_admins_only: 1, server_seq: 41 });
  });
});
