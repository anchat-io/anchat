/**
 * Use cases — compensation and validation.
 *
 * These run the REAL use case against the REAL LocalDb over real SQLite with
 * the real schema, so the multi-table DELETE cascades execute for actual rows.
 *
 * The two rollbacks are the CONSUMERS of `outbox_op_failed`, the emit pinned in
 * outbox-flusher.test.ts. Tier 1 proves the signal is sent;
 * this proves something correct happens when it arrives. Pinning only the
 * producer leaves the compensation itself unverified — and a compensation that
 * deletes the wrong thing is worse than one that never runs.
 *
 * RULE FOR THIS FILE: every assertion traces to a shipped bug or to an
 * invariant the source states.
 */
import { rollbackFailedGroupConversation } from "@/core/use-cases/conversations/rollbackFailedGroupConversation";
import { rollbackRefusedRoomCreate } from "@/core/use-cases/groups/rollbackRefusedRoomCreate";
import { isValidUsername } from "@/core/use-cases/settings";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { GroupLogStore } from "@/infrastructure/grouplog/GroupLogStore";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

let f: LocalDbFixture;
beforeEach(async () => {
  f = await makeLocalDb();
});
afterEach(async () => {
  await f.close();
});

const NOW = "2026-01-01T00:00:00.000Z";
const USER = "self-1";

const rows = (table: string, where = "1=1") =>
  (f.raw.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get() as { n: number }).n;

/**
 * A conversation with the full optimistic footprint a failed create leaves
 * behind: participants, a message, a receipt, a reaction, an attachment, and
 * the dependent outbox row.
 */
function seedConversation(opts: {
  id: string;
  type: "DIRECT" | "GROUP" | "CHANNEL";
  status: string;
  serverSeq: number | null;
}) {
  const { id, type, status, serverSeq } = opts;
  f.raw
    .prepare(
      `INSERT INTO conversations
         (conversation_id, conversation_type, created_by, created_at, updated_at, status,
          encryption_version, is_public, join_allowed_tiers, screenshot_block_enabled,
          last_seq, client_status, client_unread_count, member_list_hidden, server_seq)
       VALUES (?, ?, ?, ?, ?, ?, 3, 0, '[]', 0, 0, 'PENDING', 0, 0, ?)`,
    )
    .run(id, type, USER, NOW, NOW, status, serverSeq);
  f.raw
    .prepare(
      `INSERT INTO conversation_participants
         (participant_id, conversation_id, user_id, role, acceptance_status, joined_at)
       VALUES (?, ?, ?, 'OWNER', 'ACCEPTED', ?)`,
    )
    .run(`p-${id}`, id, USER, NOW);
  f.raw
    .prepare(
      `INSERT INTO messages
         (message_id, conversation_id, sender_id, encrypted_content, content_type,
          encryption_version, sent_at, client_status)
       VALUES (?, ?, ?, 'cipher', 'TEXT', 3, ?, 'PENDING')`,
    )
    .run(`m-${id}`, id, USER, NOW);
  f.raw
    .prepare(
      `INSERT INTO message_receipts (receipt_id, message_id, conversation_id, user_id, status, timestamp)
       VALUES (?, ?, ?, ?, 'SENT', ?)`,
    )
    .run(`r-${id}`, `m-${id}`, id, USER, NOW);
  f.raw
    .prepare(
      `INSERT INTO message_reactions (reaction_id, message_id, user_id, emoji, created_at)
       VALUES (?, ?, ?, '👍', ?)`,
    )
    .run(`rx-${id}`, `m-${id}`, USER, NOW);
  f.raw
    .prepare(
      `INSERT INTO outbox (outbox_id, op, idempotency_key, payload, status, attempts,
                           conversation_id, enqueued_at, user_id)
       VALUES (?, 'message.create', ?, '{}', 'PENDING', 0, ?, ?, ?)`,
    )
    .run(`ob-${id}`, `idem-${id}`, id, NOW, USER);
}

// LocalDb satisfies OutboxRepository's structural DbHandle at runtime; the cast
// is only because the two declare their bind type differently (SqlArg vs
// unknown), which no call here depends on.
const deps = () => ({
  db: f.db as never,
  outbox: new OutboxRepository(f.db as never, USER) as never,
  groupLog: new GroupLogStore(),
});

describe("rollbackFailedGroupConversation", () => {
  it("removes the group and its dependent rows", async () => {
    seedConversation({ id: "g-dead", type: "GROUP", status: "ACTIVE", serverSeq: null });

    const done = await rollbackFailedGroupConversation("g-dead", deps());

    expect(done).toBe(true);
    expect(rows("conversations")).toBe(0);
    expect(rows("messages")).toBe(0);
  });

  it("an open chat of the group is told the conversation is gone", async () => {
    seedConversation({ id: "g-dead", type: "GROUP", status: "ACTIVE", serverSeq: null });

    const told: string[] = [];
    f.emitter.on("conversation_meta_changed:g-dead", () => told.push("meta"));
    f.emitter.on("participants_changed:g-dead", () => told.push("participants"));

    // MUTATION: only the list told — the open chat keeps showing a group that no longer exists.
    expect(await rollbackFailedGroupConversation("g-dead", deps())).toBe(true);
    expect(told.sort()).toEqual(["meta", "participants"]);
  });

  it("NEVER touches a group the server acknowledged", async () => {
    seedConversation({ id: "g-real", type: "GROUP", status: "ACTIVE", serverSeq: 99 });

    expect(await rollbackFailedGroupConversation("g-real", deps())).toBe(false);
    expect(rows("conversations")).toBe(1);
  });

  it("refuses to roll back a DIRECT conversation", async () => {
    seedConversation({ id: "c-dm", type: "DIRECT", status: "PENDING_ACCEPTANCE", serverSeq: null });

    // The guard names `conversation_type = 'GROUP'`. The two compensations
    // delete different table sets, so applying the wrong one leaves debris.
    expect(await rollbackFailedGroupConversation("c-dm", deps())).toBe(false);
    expect(rows("conversations")).toBe(1);
  });
});

describe("rollbackRefusedRoomCreate", () => {
  /** A room of an acknowledged group, written here first, and its create's outbox row. */
  function seedRoom(status: "FAILED" | "PENDING", terminal: 0 | 1, roomSeq: number | null = null) {
    seedConversation({ id: "g-real", type: "GROUP", status: "ACTIVE", serverSeq: 7 });
    seedConversation({ id: "room-conv", type: "CHANNEL", status: "ACTIVE", serverSeq: roomSeq });
    f.raw
      .prepare(
        `INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
         VALUES ('room-1', 'room-conv', 'g-real', 'r', ?, ?)`,
      )
      .run(USER, NOW);
    f.raw
      .prepare(
        `INSERT INTO outbox (outbox_id, op, idempotency_key, payload, status, conversation_id,
                             enqueued_at, user_id, terminal, failed_reason)
         VALUES ('ob-1', 'room.create', 'room-1', ?, ?, 'g-real', ?, ?, ?, 'CONFLICT:room_limit')`,
      )
      .run(
        JSON.stringify({
          room_id: "room-1",
          conversation_id: "room-conv",
          parent_group_id: "g-real",
        }),
        status,
        NOW,
        USER,
        terminal,
      );
  }

  it("a room refused for good goes with what was typed into it; its group stays", async () => {
    seedRoom("FAILED", 1);

    let told = 0;
    f.emitter.on("rooms_changed:g-real", () => told++);

    // MUTATION: no compensation — a room that exists nowhere else stays on the screen.
    expect(await rollbackRefusedRoomCreate("ob-1", deps())).toBe(true);
    // MUTATION: the group's room list not told — the room stays in it until something else reloads it.
    expect(told).toBe(1);
    expect(rows("group_rooms")).toBe(0);
    expect(rows("conversations", "conversation_id = 'room-conv'")).toBe(0);
    expect(rows("messages", "conversation_id = 'room-conv'")).toBe(0);
    expect(rows("conversations", "conversation_id = 'g-real'")).toBe(1);
    expect(rows("messages", "conversation_id = 'g-real'")).toBe(1);
  });

  it("a create not refused for good, or a room the server acknowledged, is left alone", async () => {
    seedRoom("PENDING", 0);
    // MUTATION: a create still on its way taken back — the room lands with nothing here.
    expect(await rollbackRefusedRoomCreate("ob-1", deps())).toBe(false);
    expect(rows("group_rooms")).toBe(1);
  });

  it("NEVER touches a room the server acknowledged", async () => {
    seedRoom("FAILED", 1, 12);
    expect(await rollbackRefusedRoomCreate("ob-1", deps())).toBe(false);
    expect(rows("group_rooms")).toBe(1);
    expect(rows("conversations", "conversation_id = 'room-conv'")).toBe(1);
  });
});

describe("username validation", () => {
  it("preserves case — uniqueness is enforced case-insensitively server-side", () => {
    // The client validator must NOT reject mixed case; lowercasing here would
    // silently change the name a user typed.
    expect(isValidUsername("AliceB")).toBe(true);
    expect(isValidUsername("alice")).toBe(true);
  });

  it("rejects the empty string", () => {
    expect(isValidUsername("")).toBe(false);
  });

  it("rejects whitespace", () => {
    expect(isValidUsername("alice b")).toBe(false);
  });
});
