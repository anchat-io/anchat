/**
 * A deleted room stays deleted, through the real apply
 * handlers and the real repositories, on real SQLite.
 *
 * room.created, room.updated and room.deleted stand on one axis — the parent
 * group's seq, stamped as server_seq into every copy (serverless/room-create,
 * room-update, room-delete) — but reach a device on two topics, the parent's
 * and the member's feed, read independently. So a copy of the room older than
 * its deletion can arrive after it.
 *
 * What has to hold:
 *   - a create or update at or below a deletion's seq writes nothing, whether
 *     the room was held here or not;
 *   - one above it is a room the server holds after the delete, and lands;
 *   - an older update after a newer one changes nothing;
 *   - a delete older than the room held here deletes nothing;
 *   - the delete still ends the room's conversation — and
 *     when it arrived before the room did, the first copy it refuses ends it,
 *     once.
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
import { deleteGroupRoom } from "@/core/use-cases/groups";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import {
  restoreRefusedRoomDelete,
  restoreRefusedRoomDeletes,
} from "@/core/use-cases/groups/restoreRefusedRoomDelete";
import {
  applyRoomCreated,
  applyRoomDeleted,
  applyRoomUpdated,
} from "@/infrastructure/sync/applyHandlers/groupsRooms";

const ME = "me";
const GROUP = "g1";
const ROOM = "room-1";
const ROOM_CONV = "rc1";
const T0 = "2026-10-02T10:00:00.000Z";
const DELETED_AT_MS = 1_790_000_000_000;

let f: LocalDbFixture;

beforeEach(async () => {
  f = await makeLocalDb();
});
afterEach(() => f.close());

const deps = () =>
  ({
    roomRepo: new GroupRoomRepository(f.db as never),
    conversationRepo: new ConversationRepository(f.db as never),
    participantRepo: new ConversationParticipantRepository(f.db as never),
    selfUserId: () => ME,
    // room.created of this account's own room asks the engine to ask again; these specs are about the row, so the asks go nowhere.
    noteConversationAuthorized: () => undefined,
    enqueueKeyReconcile: () => undefined,
  }) as never;

/** The room's conversation and this user's membership of it, as conversation.created leaves them. */
function seedRoomConversation() {
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, name, created_by, created_at, updated_at)
       VALUES (?, 'CHANNEL', 'room', ?, ?, ?)`,
    )
    .run(ROOM_CONV, ME, T0, T0);
  f.raw
    .prepare(
      `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, joined_at, server_seq)
       VALUES (?, ?, ?, ?, 3)`,
    )
    .run(`${ROOM_CONV}:${ME}`, ROOM_CONV, ME, T0);
}

/** A copy of the room as the server builds it (oh.RoomJSON) at `seq`. */
function roomData(seq: number, name: string) {
  return {
    room_id: ROOM,
    parent_group_id: GROUP,
    conversation_id: ROOM_CONV,
    name,
    emoji: null,
    description: null,
    sort_order: 0,
    is_default: 0,
    posting_admins_only: 0,
    created_by: ME,
    created_at: T0,
    server_seq: seq,
  };
}

/** Delivered on a member's feed: the topic's own seq is unrelated to the room's. */
const feed = (type: string) => ({ topic: `user/${ME}/feed`, seq: 900, type }) as never;
const parent = (type: string, seq: number) =>
  ({ topic: `conversation/${GROUP}`, seq, type }) as never;

const created = (seq: number, name = "general", event = parent("room.created", seq)) =>
  f.db.runInTransaction(tx => applyRoomCreated(deps())(roomData(seq, name), tx, event));
const updated = (seq: number, name: string, event = parent("room.updated", seq)) =>
  f.db.runInTransaction(tx => applyRoomUpdated(deps())(roomData(seq, name), tx, event));
const deleted = (seq: number, event = feed("room.deleted")) =>
  f.db.runInTransaction(tx =>
    applyRoomDeleted(deps())(
      {
        room_id: ROOM,
        parent_group_id: GROUP,
        conversation_id: ROOM_CONV,
        server_timestamp: DELETED_AT_MS,
        server_seq: seq,
      },
      tx,
      event,
    ),
  );

const room = () =>
  f.raw.prepare(`SELECT name, server_seq FROM group_rooms WHERE room_id = ?`).get(ROOM) as
    { name: string; server_seq: number } | undefined;
const tombstone = () =>
  f.raw
    .prepare(`SELECT server_seq, conversation_id FROM group_room_tombstones WHERE room_id = ?`)
    .get(ROOM) as { server_seq: number; conversation_id: string | null } | undefined;
const conversation = () =>
  f.raw
    .prepare(`SELECT deleted_at, status FROM conversations WHERE conversation_id = ?`)
    .get(ROOM_CONV) as { deleted_at: string | null; status: string };
const myMembership = () =>
  f.raw
    .prepare(
      `SELECT left_at FROM conversation_participants WHERE conversation_id = ? AND user_id = ?`,
    )
    .get(ROOM_CONV, ME) as { left_at: string | null };
const wipes = () =>
  (
    f.raw
      .prepare(`SELECT COUNT(*) AS n FROM conversation_wipes WHERE conversation_id = ?`)
      .get(ROOM_CONV) as { n: number }
  ).n;
const roomsOfGroup = () => new GroupRoomRepository(f.db as never).getRoomsByGroup(GROUP, ME);

describe("a create older than the delete never brings the room back", () => {
  it("the parent topic's room.created read after the feed's room.deleted writes nothing", async () => {
    seedRoomConversation();
    // The feed is read first: the room, then its deletion.
    await created(10, "general", feed("room.created"));
    await deleted(20);
    // Then the parent topic, carrying the same room.created at the same seq.
    await created(10);

    // MUTATION: record no tombstone in deleteFromSync → the room row is back.
    expect(room()).toBeUndefined();
    expect(await roomsOfGroup()).toEqual([]);
  });

  it("an update older than the delete writes nothing either", async () => {
    seedRoomConversation();
    await created(10);
    await deleted(20);
    await updated(15, "renamed");

    // MUTATION: record no tombstone in deleteFromSync → the room is back under
    // its new name.
    expect(room()).toBeUndefined();
  });

  it("a copy at the delete's own seq is refused, not only an older one", async () => {
    seedRoomConversation();
    await deleted(20);
    await created(20);

    // MUTATION: the handler's `seq <= tombstone.server_seq` relaxed to `<` →
    // the copy at the tombstone's seq is not recognised as the deleted room,
    // and its conversation stays live.
    expect(room()).toBeUndefined();
    expect(conversation().status).toBe("DELETED");
  });

  it("a delete that arrives before the room ever did still keeps it out", async () => {
    seedRoomConversation();
    await deleted(20);
    await created(10, "general", feed("room.created"));
    await updated(15, "renamed");

    // MUTATION: record no tombstone in deleteFromSync → the never-held room is
    // created by the late copy; drop the handler's refusal → the tombstone
    // never learns the conversation.
    expect(room()).toBeUndefined();
    expect(tombstone()).toEqual({ server_seq: 20, conversation_id: ROOM_CONV });
  });

  it("a room at a seq above the delete lands: the server holds it after the delete", async () => {
    seedRoomConversation();
    await deleted(20);
    await created(30, "again");

    // MUTATION: refuse every copy once a tombstone exists → the room the server
    // holds now never appears.
    expect(room()).toEqual({ name: "again", server_seq: 30 });
  });
});

describe("the repository holds the rule for every caller of upsertFromSync", () => {
  const upsert = (seq: number, name: string) =>
    f.db.runInTransaction(tx =>
      new GroupRoomRepository(f.db as never).upsertFromSync(
        (({ server_seq: _s, ...row }) => row)(roomData(seq, name)),
        seq,
        tx,
      ),
    );
  const tombstoneAt = (seq: number) =>
    f.db.runInTransaction(tx =>
      new GroupRoomRepository(f.db as never).deleteFromSync(
        {
          roomId: ROOM,
          parentGroupId: GROUP,
          serverSeq: seq,
          deletedAt: T0,
          conversationId: ROOM_CONV,
        },
        tx,
      ),
    );

  it("writes nothing at or below a tombstone's seq", async () => {
    await tombstoneAt(20);
    await upsert(10, "older");
    await upsert(20, "same");

    // MUTATION: drop the NOT EXISTS guard from upsertFromSync's SELECT → the
    // older copy lands; relax `t.server_seq >= ?` to `>` → the copy at the
    // tombstone's own seq lands.
    expect(room()).toBeUndefined();
  });

  it("writes a room above the tombstone's seq", async () => {
    await tombstoneAt(20);
    await upsert(21, "after");

    // MUTATION: refuse whenever any tombstone exists → a room the server holds
    // after the delete never lands.
    expect(room()).toEqual({ name: "after", server_seq: 21 });
  });
});

describe("an older event after a newer one changes nothing", () => {
  it("an older room.updated read after a newer one keeps the newer name", async () => {
    await created(10);
    await updated(18, "newer");
    await updated(15, "older", feed("room.updated"));

    // MUTATION: drop the monotonic `excluded.server_seq > group_rooms.server_seq`
    // guard → the older name wins.
    expect(room()).toEqual({ name: "newer", server_seq: 18 });
  });

  it("a delete older than the room held here deletes nothing and ends nothing", async () => {
    seedRoomConversation();
    await created(30);
    await deleted(20);

    // MUTATION: delete the row whatever its seq → the room the server holds
    // after the delete is gone, and its conversation ended.
    expect(room()).toEqual({ name: "general", server_seq: 30 });
    expect(conversation().deleted_at).toBeNull();
    expect(myMembership().left_at).toBeNull();
    expect(wipes()).toBe(0);
  });

  it("a delete delivered again keeps the tombstone at its seq", async () => {
    seedRoomConversation();
    await created(10);
    await deleted(20);
    await deleted(20, parent("room.deleted", 20));
    await created(10);

    expect(room()).toBeUndefined();
    expect(tombstone()).toEqual({ server_seq: 20, conversation_id: ROOM_CONV });
  });
});

describe("the delete still ends the room's conversation", () => {
  it("the room held here: its conversation is deleted, this user left, the erase armed", async () => {
    seedRoomConversation();
    await created(10);
    await deleted(20);

    expect(conversation()).toEqual({
      deleted_at: new Date(DELETED_AT_MS).toISOString(),
      status: "DELETED",
    });
    expect(myMembership().left_at).not.toBeNull();
    expect(wipes()).toBe(1);
  });

  it("the room never held here: the delete names its conversation and ends it, once", async () => {
    seedRoomConversation();

    await deleted(20);

    // MUTATION: the conversation read only from the local row — a device
    // that never held the room keeps its conversation live, its member still
    // in it.
    expect(conversation()).toEqual({
      deleted_at: new Date(DELETED_AT_MS).toISOString(),
      status: "DELETED",
    });
    expect(myMembership().left_at).not.toBeNull();
    expect(wipes()).toBe(1);

    // A copy the tombstone refuses re-does nothing.
    const before = f.executed.length;
    await created(10, "general", feed("room.created"));
    expect(f.executed.slice(before).join("\n")).not.toContain(
      "UPDATE conversations SET deleted_at",
    );
    expect(wipes()).toBe(1);
  });

  it("a delete that names no conversation is refused", async () => {
    await expect(
      f.db.runInTransaction(tx =>
        applyRoomDeleted(deps())(
          {
            room_id: ROOM,
            parent_group_id: GROUP,
            server_timestamp: DELETED_AT_MS,
            server_seq: 20,
          },
          tx,
          feed("room.deleted"),
        ),
      ),
    ).rejects.toThrow("without the room's conversation_id");
  });

  it("a late copy of a room of a group deleted here never brings it back", async () => {
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, name, created_by, created_at, updated_at, deleted_at, status)
         VALUES (?, 'GROUP', 'g', ?, ?, ?, ?, 'DELETED')`,
      )
      .run(GROUP, ME, T0, T0, T0);

    await created(10, "general", feed("room.created"));

    // MUTATION: the parent's delete ignored — the group's delete drops its
    // rooms with no delete of each, and a late room.created puts one back.
    expect(f.raw.prepare(`SELECT room_id FROM group_rooms`).all()).toEqual([]);
  });

  it("a snapshot's room older than its delete is refused too — the backfill is the other writer", async () => {
    await deleted(20);
    // Not by the erase of its conversation (that holds a row on its own): by
    // the tombstone alone.
    f.raw.exec(`DELETE FROM conversation_wipes`);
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
      { cursor: 1, group_rooms: [roomData(10, "general")] } as never,
      infra as never,
      ME,
      new Date().toISOString(),
      newHeldRows(),
    );

    // MUTATION: the tombstone check left to the live apply — a backfilled
    // snapshot row brings the deleted room back (the rule: every writer
    // of a row owes what the apply owes). The row itself, not a reader, which
    // may filter it out by its conversation's delete.
    expect(f.raw.prepare(`SELECT room_id FROM group_rooms`).all()).toEqual([]);
  });

  it("an admin's own delete leaves the room's version, so a copy no newer arriving before the echo stays out", async () => {
    await created(10);
    await f.db.runInTransaction(tx =>
      new GroupRoomRepository(f.db as never).deleteLocal(ROOM, GROUP, tx),
    );

    // A copy of the room as it stood, from the feed, before the delete's echo.
    await created(10, "general", feed("room.created"));
    // MUTATION: the local delete leaving no tombstone — the room comes back
    // until the echo.
    expect(f.raw.prepare(`SELECT room_id FROM group_rooms`).all()).toEqual([]);

    // A room the server holds after (newer) still lands.
    await updated(15, "renamed");
    expect(f.raw.prepare(`SELECT name FROM group_rooms`).all()).toEqual([{ name: "renamed" }]);
  });

  describe("a delete the server refused", () => {
    const roomRows = () => f.raw.prepare(`SELECT room_id, name, server_seq FROM group_rooms`).all();
    const failedDelete = (
      status: string,
      terminal: number,
      reason = "AUTH_FORBIDDEN: only OWNER or ADMIN",
    ) =>
      f.raw
        .prepare(
          `INSERT INTO outbox (outbox_id, op, payload, idempotency_key, status, terminal, enqueued_at, attempts, failed_reason)
           VALUES ('ob-1', 'room.delete', ?, ?, ?, ?, ?, 8, ?)`,
        )
        .run(JSON.stringify({ room_id: ROOM, deleted_at: T0 }), ROOM, status, terminal, T0, reason);

    it("comes back as it stood, and its copies land again", async () => {
      await created(10);
      await f.db.runInTransaction(tx =>
        new GroupRoomRepository(f.db as never).deleteLocal(ROOM, GROUP, tx),
      );
      failedDelete("FAILED", 1);

      const restored = await restoreRefusedRoomDelete("ob-1", {
        db: f.db as never,
        roomRepo: new GroupRoomRepository(f.db as never),
      });

      // MUTATION: nothing restores a refused delete — the room the server
      // still holds is gone from this device, every copy of it refused.
      expect(restored).toBe(true);
      expect(roomRows()).toEqual([{ room_id: ROOM, name: "general", server_seq: 10 }]);
      expect(f.raw.prepare(`SELECT * FROM group_room_tombstones`).all()).toEqual([]);
    });

    it("a delete the server announced since stays deleted", async () => {
      await created(10);
      await f.db.runInTransaction(tx =>
        new GroupRoomRepository(f.db as never).deleteLocal(ROOM, GROUP, tx),
      );
      await deleted(12);
      failedDelete("FAILED", 1);

      // MUTATION: room.deleted leaving the local copy in the tombstone — a
      // refusal of a stale retry would bring back a room the server deleted.
      expect(
        await restoreRefusedRoomDelete("ob-1", {
          db: f.db as never,
          roomRepo: new GroupRoomRepository(f.db as never),
        }),
      ).toBe(false);
      expect(roomRows()).toEqual([]);
    });

    it("a room the server no longer holds stays deleted", async () => {
      await created(10);
      await f.db.runInTransaction(tx =>
        new GroupRoomRepository(f.db as never).deleteLocal(ROOM, GROUP, tx),
      );
      failedDelete("FAILED", 1);

      // Another admin deleted it first: room-delete answers NOT_FOUND.
      f.raw.prepare(`UPDATE outbox SET failed_reason = 'NOT_FOUND: room not found'`).run();
      // MUTATION: any terminal refusal restoring — the room would exist on this
      // device alone, for good if the other admin's room.deleted never arrives.
      expect(
        await restoreRefusedRoomDelete("ob-1", {
          db: f.db as never,
          roomRepo: new GroupRoomRepository(f.db as never),
        }),
      ).toBe(false);
      expect(roomRows()).toEqual([]);
    });

    it("comes back at boot when nothing heard the refusal", async () => {
      await created(10);
      await f.db.runInTransaction(tx =>
        new GroupRoomRepository(f.db as never).deleteLocal(ROOM, GROUP, tx),
      );
      failedDelete("FAILED", 1);

      // MUTATION: the restore driven only by the in-memory event — an app
      // killed after the mark keeps the room gone for good.
      expect(
        await restoreRefusedRoomDeletes({
          db: f.db as never,
          roomRepo: new GroupRoomRepository(f.db as never),
        }),
      ).toBe(1);
      expect(roomRows()).toEqual([{ room_id: ROOM, name: "general", server_seq: 10 }]);
    });

    it("a room of a group deleted here is not put back", async () => {
      await created(10);
      await f.db.runInTransaction(tx =>
        new GroupRoomRepository(f.db as never).deleteLocal(ROOM, GROUP, tx),
      );
      failedDelete("FAILED", 1);
      f.raw
        .prepare(
          `INSERT INTO conversations (conversation_id, conversation_type, name, created_by, created_at, updated_at, deleted_at)
           VALUES (?, 'GROUP', 'g', ?, ?, ?, ?)
           ON CONFLICT(conversation_id) DO UPDATE SET deleted_at = excluded.deleted_at`,
        )
        .run(GROUP, ME, T0, T0, T0);

      // MUTATION: the restore without the parent guard every room writer has.
      expect(
        await restoreRefusedRoomDelete("ob-1", {
          db: f.db as never,
          roomRepo: new GroupRoomRepository(f.db as never),
        }),
      ).toBe(false);
      expect(roomRows()).toEqual([]);
    });

    it("a second delete keeps the room as it stood then", async () => {
      await created(10);
      await f.db.runInTransaction(tx =>
        new GroupRoomRepository(f.db as never).deleteLocal(ROOM, GROUP, tx),
      );
      await updated(12, "renamed"); // another admin, newer
      await f.db.runInTransaction(tx =>
        new GroupRoomRepository(f.db as never).deleteLocal(ROOM, GROUP, tx),
      );
      failedDelete("FAILED", 1);

      await restoreRefusedRoomDelete("ob-1", {
        db: f.db as never,
        roomRepo: new GroupRoomRepository(f.db as never),
      });

      // MUTATION: the tombstone keeping the first copy — the refusal restores
      // a room older than the one the server holds.
      expect(roomRows()).toEqual([{ room_id: ROOM, name: "renamed", server_seq: 12 }]);
    });

    it("deleting it again after the refusal sends a delete again", async () => {
      await created(10);
      failedDelete("FAILED", 1);

      await deleteGroupRoom({ roomId: ROOM, parentGroupId: GROUP, adminUserId: ME }, {
        db: f.db,
        roomRepo: new GroupRoomRepository(f.db as never),
        outbox: new OutboxRepository(f.db as never, ME),
        participantRepo: { getAcceptedRole: async () => "ADMIN" },
        now: () => new Date(T0),
      } as never);

      // MUTATION: the refused row left holding (op, key) — the new delete is
      // queued as nothing, never sent and never refused: the room is gone here
      // alone while the server keeps it.
      expect(f.raw.prepare(`SELECT status FROM outbox WHERE op = 'room.delete'`).all()).toEqual([
        { status: "PENDING" },
      ]);
    });

    it("a delete the server acknowledged is never restored", async () => {
      await created(10);
      await f.db.runInTransaction(tx =>
        new GroupRoomRepository(f.db as never).deleteLocal(ROOM, GROUP, tx),
      );
      await f.db.runInTransaction(tx =>
        new GroupRoomRepository(f.db as never).confirmDeleted(ROOM, tx),
      );
      failedDelete("FAILED", 1); // a stale retry of it, refused

      // MUTATION: confirmDeleted keeping the saved room — the refusal of a
      // retry restores a room the server deleted.
      expect(
        await restoreRefusedRoomDelete("ob-1", {
          db: f.db as never,
          roomRepo: new GroupRoomRepository(f.db as never),
        }),
      ).toBe(false);
      expect(roomRows()).toEqual([]);
    });

    it("a delete that only ran out of retries is left to land", async () => {
      await created(10);
      await f.db.runInTransaction(tx =>
        new GroupRoomRepository(f.db as never).deleteLocal(ROOM, GROUP, tx),
      );
      failedDelete("FAILED", 0);

      expect(
        await restoreRefusedRoomDelete("ob-1", {
          db: f.db as never,
          roomRepo: new GroupRoomRepository(f.db as never),
        }),
      ).toBe(false);
      expect(roomRows()).toEqual([]);
    });
  });
});
