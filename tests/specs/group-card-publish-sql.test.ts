/**
 * group-card.publish's commit, EXECUTED.
 *
 * The exact statements serverless/group-card-publish commits — written to
 * tests/vectors/group-card-publish-ops.json by its vectors_test.go, which fails when
 * the code stops producing them — run against a real SQLite with
 * db/schema.server.sql. The Go tests script the read that comes BEFORE the commit;
 * here each vector meets rows that read never saw, so what is held is the commit's
 * own guard, the last word on every write:
 *
 *  - a card is stored only for a current, accepted member of the conversation;
 *  - only in a group that stands, never in one of its rooms;
 *  - never for a member Ghost Trail hides there, unless it made an exception for
 *    that group or showed itself there (a message or a reaction of its own that
 *    stands, in the group or one of its rooms);
 *  - only at the profile's current epoch;
 *  - only over exactly the row the writer read (compare-and-set);
 *  - a refusal names the FIRST of those that failed, in that order, built from the
 *    rows it was refused on, and changes nothing;
 *  - a take-down removes the caller's row alone, and is not held back by the two
 *    rules about what may stand (visibility, epoch);
 *  - nothing is announced to anyone.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
interface Op {
  kind: "exec" | "query";
  sql: string;
  args?: unknown[];
}
const VECTORS = Object.fromEntries(
  (
    JSON.parse(
      readFileSync(join(ROOT, "tests", "vectors", "group-card-publish-ops.json"), "utf8"),
    ) as { name: string; ops: Op[] }[]
  ).map(v => [v.name, v.ops]),
);
const FIRST = "a first card at epoch 1 over no row";
const SECOND = "a card at epoch 2 under another key over the first";
const DOWN = "the second card taken down";
const DOWN_NOTHING = "a take-down by a writer that read no row";

/** The card a vector stores, as its upsert binds it. */
function cardOf(name: string) {
  const put = VECTORS[name].find(op => op.sql.startsWith("INSERT INTO group_card_keys"));
  if (!put) throw new Error(`${name} stores no card`);
  const [conversation_id, user_id, archive_key_id, profile_epoch, sealed] = put.args as [
    string,
    string,
    string,
    number,
    string,
  ];
  return { conversation_id, user_id, archive_key_id, profile_epoch, sealed };
}
const A = cardOf(FIRST);
const B = cardOf(SECOND);

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  group("g-1");
  member("user-1", "g-1");
  member("other", "g-1");
  profileAt(1);
});
afterEach(() => db.close());

function group(id: string, type = "GROUP") {
  db.prepare(
    `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
     VALUES (?, ?, 'ACTIVE', 'owner', 't', 't')`,
  ).run(id, type);
}
function member(u: string, g: string, acceptance: string | null = "ACCEPTED") {
  db.prepare(
    `INSERT INTO conversation_participants
       (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
     VALUES (?, ?, ?, 'MEMBER', 't', ?)`,
  ).run(`${g}:${u}`, g, u, acceptance);
}
const profileAt = (epoch: number, user = "user-1") =>
  db.prepare(`INSERT OR REPLACE INTO profiles VALUES (?, ?, 1, 'f', 'c')`).run(user, epoch);
const ghostTrail = (on: 0 | 1, user = "user-1") =>
  db
    .prepare(
      `INSERT INTO user_settings (user_id, ghost_trail_enabled) VALUES (?, ?)
       ON CONFLICT(user_id) DO UPDATE SET ghost_trail_enabled = excluded.ghost_trail_enabled`,
    )
    .run(user, on);
const exempt = (g: string, user = "user-1") =>
  db
    .prepare(
      `UPDATE conversation_participants SET ghost_trail_exempt = 1 WHERE conversation_id = ? AND user_id = ?`,
    )
    .run(g, user);
/** A row as another write left it. */
const stands = (
  c: { archive_key_id: string; profile_epoch: number; sealed: string },
  user = "user-1",
  g = "g-1",
) =>
  db
    .prepare(`INSERT INTO group_card_keys VALUES (?, ?, ?, ?, ?)`)
    .run(g, user, c.archive_key_id, c.profile_epoch, c.sealed);

type Rows = Record<string, unknown>[];
function committed(name: string) {
  const reads: Rows[] = [];
  db.exec("BEGIN");
  for (const [i, op] of VECTORS[name].entries()) {
    try {
      const st = db.prepare(op.sql);
      const args = (op.args ?? []) as never[];
      if (op.kind === "query") reads.push(st.all(...args) as Rows);
      else st.run(...args);
    } catch (e) {
      db.exec("ROLLBACK");
      throw new Error(`statement ${i} failed: ${String(e)}`);
    }
  }
  db.exec("COMMIT");
  const record = reads[reads.length - 1][0];
  return {
    applied: record.applied,
    seq: record.server_seq,
    answer: JSON.parse(String(record.answer)) as Record<string, any>,
  };
}
const all = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...(args as never[])) as Rows;
const rows = () =>
  all(
    `SELECT conversation_id, user_id, archive_key_id, profile_epoch, sealed
       FROM group_card_keys ORDER BY conversation_id, user_id`,
  );
const refusal = (code: string, reason: string, details: Record<string, unknown> = {}) => ({
  result: null,
  error: { code, message: reason, retryable: false, details: { reason, ...details } },
});

describe("a card is stored for a visible member of a group, and nobody is told", () => {
  test("a first card lands as sent, answers stored with no seq, and writes no event and nothing owed", () => {
    const r = committed(FIRST);

    expect(r.applied).toBe(1);
    // MUTATION: a home topic for the write — the answer carries a seq and the commit an event every member's device can time.
    expect(r.answer).toEqual({ result: { stored: true } });
    expect(r.seq).toBeNull();
    expect(rows()).toEqual([A]);
    expect(all(`SELECT 1 FROM events`)).toEqual([]);
    expect(all(`SELECT 1 FROM fanout_owed`)).toEqual([]);
    expect(all(`SELECT 1 FROM event_seq`)).toEqual([]);
  });

  test("the write's record keeps neither the sealed bytes nor the key id", () => {
    committed(FIRST);
    const record = JSON.stringify(all(`SELECT * FROM idempotency_log`));
    // MUTATION: the request digested or answered whole — the record outlives the row it wrote.
    expect(record).not.toContain(A.sealed);
    expect(record).not.toContain(A.archive_key_id);
  });

  test("an acceptance left NULL is an accepted member's", () => {
    db.exec(`DELETE FROM conversation_participants WHERE user_id = 'user-1'`);
    member("user-1", "g-1", null);
    expect(committed(FIRST).applied).toBe(1);
  });
});

describe("only a current, accepted member of the conversation", () => {
  const notAParticipant = refusal("AUTH_FORBIDDEN", "not_a_participant");

  test("someone with no row in the group is refused not_a_participant and stores nothing", () => {
    db.exec(`DELETE FROM conversation_participants WHERE user_id = 'user-1'`);

    const r = committed(FIRST);

    // MUTATION: the membership left out of the guard — any account files a card in any group it can name.
    expect(r.applied).toBe(0);
    expect(r.answer).toEqual(notAParticipant);
    expect(rows()).toEqual([]);
  });

  test("a member who left between the function's read and its commit is refused", () => {
    db.exec(`UPDATE conversation_participants SET left_at = 't2' WHERE user_id = 'user-1'`);
    // MUTATION: `left_at IS NULL` dropped — a removed member puts its card back.
    expect(committed(FIRST).answer).toEqual(notAParticipant);
    expect(rows()).toEqual([]);
  });

  test.each(["PENDING", "DECLINED"])("a %s request or invitation is not a member", acceptance => {
    db.exec(`DELETE FROM conversation_participants WHERE user_id = 'user-1'`);
    member("user-1", "g-1", acceptance);
    // MUTATION: the acceptance not asked — a stranger who asked to join a public group is listed among its members' cards.
    expect(committed(FIRST).answer).toEqual(notAParticipant);
    expect(rows()).toEqual([]);
  });

  test("membership of another group is not membership of this one", () => {
    db.exec(`DELETE FROM conversation_participants WHERE user_id = 'user-1'`);
    group("g-2");
    member("user-1", "g-2");
    // MUTATION: the member read by account alone.
    expect(committed(FIRST).answer).toEqual(notAParticipant);
  });

  test("someone who is not a member is told that and nothing about the conversation", () => {
    // Not a member, of a conversation that is a room, hidden, at another epoch, over another row.
    db.exec(`DELETE FROM conversation_participants WHERE user_id = 'user-1'`);
    room("g-1", "parent");
    ghostTrail(1);
    profileAt(7);
    // MUTATION: the group asked before the membership — a stranger learns which ids are rooms.
    expect(committed(FIRST).answer).toEqual(notAParticipant);
  });
});

function room(conversationId: string, parent: string) {
  db.prepare(
    `INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
     VALUES (?, ?, ?, 'room', 'owner', 't')`,
  ).run(`room:${conversationId}`, conversationId, parent);
}

describe("only in a group that stands, never in a room", () => {
  const groupOnly = refusal("VALIDATION_FAILED", "group_only");

  test("a room of a group is refused group_only: a room keeps its group's cards", () => {
    room("g-1", "parent");

    const r = committed(FIRST);

    // MUTATION: the room test dropped — a member files one card per room and the server learns which rooms it opens.
    expect(r.applied).toBe(0);
    expect(r.answer).toEqual(groupOnly);
    expect(rows()).toEqual([]);
  });

  test("a group that ended is refused", () => {
    db.exec(`UPDATE conversations SET deleted_at = 't2', status = 'DELETED'`);
    // MUTATION: `deleted_at IS NULL` dropped.
    expect(committed(FIRST).answer).toEqual(groupOnly);
  });

  test("a conversation of another type is refused", () => {
    db.exec(`UPDATE conversations SET conversation_type = 'SPACE'`);
    expect(committed(FIRST).answer).toEqual(groupOnly);
  });

  test("a conversation with no row at all is refused", () => {
    db.exec(`DELETE FROM conversations`);
    expect(committed(FIRST).answer).toEqual(groupOnly);
  });

  test("a room is named before visibility, epoch and the stored row", () => {
    room("g-1", "parent");
    ghostTrail(1);
    profileAt(7);
    stands(B);
    expect(committed(FIRST).answer).toEqual(groupOnly);
  });

  test("a take-down in a room is refused too", () => {
    room("g-1", "parent");
    expect(committed(DOWN_NOTHING).answer).toEqual(groupOnly);
  });
});

describe("never for a member Ghost Trail hides in that group", () => {
  const hidden = refusal("CONFLICT", "card_hidden");

  test("Ghost Trail on and no exception: refused card_hidden, nothing stored", () => {
    ghostTrail(1);

    const r = committed(FIRST);

    // MUTATION: the visibility left out of the guard — the list of rows names a member the member list hides.
    expect(r.applied).toBe(0);
    expect(r.answer).toEqual(hidden);
    expect(rows()).toEqual([]);
  });

  test("Ghost Trail on with an exception for THIS group: stored", () => {
    ghostTrail(1);
    exempt("g-1");
    expect(committed(FIRST).applied).toBe(1);
    expect(rows()).toEqual([A]);
  });

  test("an exception for another group, or another member's exception here, is not one", () => {
    ghostTrail(1);
    group("g-2");
    member("user-1", "g-2");
    exempt("g-2");
    exempt("g-1", "other");
    // MUTATION: the exception read by account alone, or by conversation alone.
    expect(committed(FIRST).answer).toEqual(hidden);
  });

  test("Ghost Trail off, with or without a settings row: stored", () => {
    expect(committed(FIRST).applied).toBe(1);
    db.exec(`DELETE FROM group_card_keys; DELETE FROM idempotency_log`);
    ghostTrail(0);
    expect(committed(FIRST).applied).toBe(1);
  });

  test("another account's Ghost Trail hides nobody else", () => {
    ghostTrail(1, "other");
    expect(committed(FIRST).applied).toBe(1);
  });

  test("hidden is named before the epoch and the stored row", () => {
    ghostTrail(1);
    profileAt(7);
    stands(B);
    expect(committed(FIRST).answer).toEqual(hidden);
  });
});

describe("a hidden member that showed itself in the group keeps its card there", () => {
  const hidden = refusal("CONFLICT", "card_hidden");
  const message = (
    id: string,
    conv = "g-1",
    over: { sender?: string; seq?: number | null; deleted?: string | null } = {},
  ) =>
    db
      .prepare(
        `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at, server_seq, deleted_at)
         VALUES (?, ?, ?, 'x', 't', ?, ?)`,
      )
      .run(
        id,
        conv,
        over.sender ?? "user-1",
        over.seq === undefined ? 1 : over.seq,
        over.deleted ?? null,
      );
  const reaction = (messageId: string, user = "user-1") =>
    db
      .prepare(
        `INSERT INTO message_reactions (reaction_id, message_id, user_id, emoji, created_at, server_seq)
         VALUES (?, ?, ?, 'x', 't', 2)`,
      )
      .run(`r-${messageId}-${user}`, messageId, user);

  test("a hidden author's put lands", () => {
    ghostTrail(1);
    message("m-1");
    // MUTATION: back to `NOT hidden` alone — an author's card is refused and a newcomer draws no name.
    expect(committed(FIRST).applied).toBe(1);
    expect(rows()).toEqual([A]);
  });

  test("a hidden member's own reaction alone lets the card stand", () => {
    ghostTrail(1);
    message("m-1", "g-1", { sender: "other" });
    reaction("m-1");
    // MUTATION: reactions left out of the rule — a member who only reacted is refused.
    expect(committed(FIRST).applied).toBe(1);
  });

  test("a message in one of the group's rooms counts for the group", () => {
    ghostTrail(1);
    room("room-1", "g-1");
    message("m-1", "room-1");
    // MUTATION: the room clause dropped — a member who wrote only in a room is refused.
    expect(committed(FIRST).applied).toBe(1);
  });

  test("a hidden non-author is refused card_hidden", () => {
    ghostTrail(1);
    message("m-1", "g-1", { sender: "other" });
    expect(committed(FIRST).answer).toEqual(hidden);
    expect(rows()).toEqual([]);
  });

  test("a deleted message, an unplaced one, one in another group, or a removed reaction shows nobody", () => {
    ghostTrail(1);
    group("g-2");
    message("m-del", "g-1", { deleted: "t2" });
    message("m-unplaced", "g-1", { seq: null });
    message("m-far", "g-2");
    message("m-other", "g-1", { sender: "other" });
    reaction("m-other");
    db.exec(`UPDATE message_reactions SET removed = 1`);
    // MUTATION: `deleted_at IS NULL`, `server_seq IS NOT NULL` or `removed = 0` dropped.
    expect(committed(FIRST).answer).toEqual(hidden);
  });

  test("a reaction on a message that was deleted shows nobody", () => {
    ghostTrail(1);
    message("m-1", "g-1", { sender: "other", deleted: "t2" });
    reaction("m-1");
    expect(committed(FIRST).answer).toEqual(hidden);
  });
});

describe("only at the profile's current epoch", () => {
  test("a key of epoch 1 after the profile moved to 2 is refused card_epoch with the current epoch", () => {
    profileAt(2);

    const r = committed(FIRST);

    // MUTATION: the epoch term dropped — a device behind its sibling's rotation puts back the key the rotation retired.
    expect(r.applied).toBe(0);
    expect(r.answer).toEqual(refusal("CONFLICT", "card_epoch", { current_epoch: 2 }));
    expect(rows()).toEqual([]);
  });

  test("a key of an epoch AHEAD of the profile is refused the same way", () => {
    // The vector's card is at epoch 2; the profile is still at 1.
    stands(A);
    expect(committed(SECOND).answer).toEqual(
      refusal("CONFLICT", "card_epoch", { current_epoch: 1 }),
    );
    expect(rows()).toEqual([A]);
  });

  test("with no profile there is no card: current_epoch 0", () => {
    db.exec(`DELETE FROM profiles`);
    // MUTATION: the epoch term reading NULL = 1 as unknown and passing.
    expect(committed(FIRST).answer).toEqual(
      refusal("CONFLICT", "card_epoch", { current_epoch: 0 }),
    );
  });

  test("another account's epoch decides nothing", () => {
    profileAt(9, "other");
    expect(committed(FIRST).applied).toBe(1);
  });

  test("the epoch is named before the stored row", () => {
    profileAt(7);
    stands(B);
    expect(committed(FIRST).answer.error.details.reason).toBe("card_epoch");
  });
});

describe("compare-and-set on the stored row", () => {
  test("a second card replaces exactly the row the writer read: one row, the new key, epoch and bytes", () => {
    committed(FIRST);
    profileAt(2);

    const r = committed(SECOND);

    expect(r.applied).toBe(1);
    expect(r.answer).toEqual({ result: { stored: true } });
    // MUTATION: a column left out of the upsert's update — the row names the new key over the old bytes.
    expect(rows()).toEqual([B]);
  });

  test("a writer that read no row is refused card_changed with the row that stands", () => {
    stands(B);

    const r = committed(FIRST);

    // MUTATION: the compare dropped — two devices of one account overwrite each other for ever.
    expect(r.applied).toBe(0);
    expect(r.answer).toEqual(
      refusal("CONFLICT", "card_changed", {
        current: { archive_key_id: B.archive_key_id, profile_epoch: B.profile_epoch },
      }),
    );
    expect(rows()).toEqual([B]);
  });

  test("a writer whose row is gone is refused with current null", () => {
    profileAt(2);
    const r = committed(SECOND);
    expect(r.applied).toBe(0);
    expect(r.answer).toEqual(refusal("CONFLICT", "card_changed", { current: null }));
    expect(rows()).toEqual([]);
  });

  test("the same key at another epoch is another row", () => {
    profileAt(2);
    stands({ ...A, profile_epoch: 2 });
    // MUTATION: the compare on the key id alone.
    expect(committed(SECOND).answer.error.details).toEqual({
      reason: "card_changed",
      current: { archive_key_id: A.archive_key_id, profile_epoch: 2 },
    });
  });

  test("the same epoch under another key is another row", () => {
    profileAt(2);
    stands({ ...B, profile_epoch: 1 });
    // MUTATION: the compare on the epoch alone.
    expect(committed(SECOND).answer.error.details.reason).toBe("card_changed");
    expect(rows()).toEqual([{ ...B, profile_epoch: 1 }]);
  });

  test("another member's row, and this member's row in another group, are not the row compared or written", () => {
    group("g-2");
    member("user-1", "g-2");
    stands(B, "other");
    stands(B, "user-1", "g-2");

    expect(committed(FIRST).applied).toBe(1);

    // MUTATION: the upsert keyed on the account alone — a card in one group replaces the card in another.
    expect(rows()).toEqual([{ ...B, user_id: "other" }, A, { ...B, conversation_id: "g-2" }]);
  });
});

describe("taking the card down", () => {
  test("removes exactly the row the writer read and answers stored false", () => {
    stands(B);
    stands(A, "other");

    const r = committed(DOWN);

    expect(r.applied).toBe(1);
    expect(r.answer).toEqual({ result: { stored: false } });
    // MUTATION: the delete scoped to the conversation — every member's card goes with one member's.
    expect(rows()).toEqual([{ ...A, user_id: "other" }]);
  });

  test("is not held back by Ghost Trail or by the epoch: a hidden member's row must come down", () => {
    stands(B);
    db.exec(`DELETE FROM profiles`);
    // The settings row written directly: the table's own trigger is not this test's subject.
    db.exec(`INSERT INTO user_settings (user_id, ghost_trail_enabled) VALUES ('user-1', 1)`);

    const r = committed(DOWN);

    // MUTATION: the put's guard reused for a take-down — the one write that hides a member is refused because it is hidden.
    expect(r.applied).toBe(1);
    expect(rows()).toEqual([]);
  });

  test("over a row that moved is refused card_changed and leaves it", () => {
    stands(A);

    const r = committed(DOWN);

    // MUTATION: no compare on a take-down — a device that read an old row deletes its sibling's new card.
    expect(r.applied).toBe(0);
    expect(r.answer).toEqual(
      refusal("CONFLICT", "card_changed", {
        current: { archive_key_id: A.archive_key_id, profile_epoch: A.profile_epoch },
      }),
    );
    expect(rows()).toEqual([A]);
  });

  test("of no row by a writer that read none is done, and changes nothing", () => {
    stands(A, "other");

    const r = committed(DOWN_NOTHING);

    // MUTATION: a take-down that requires a row — a device retries one that is already gone.
    expect(r.applied).toBe(1);
    expect(r.answer).toEqual({ result: { stored: false } });
    expect(rows()).toEqual([{ ...A, user_id: "other" }]);
  });

  test("by a writer that read none, over a row that stands, is refused", () => {
    stands(A);
    expect(committed(DOWN_NOTHING).answer.error.details.reason).toBe("card_changed");
    expect(rows()).toEqual([A]);
  });

  test("by someone who is no longer a member is refused not_a_participant", () => {
    db.exec(`UPDATE conversation_participants SET left_at = 't2' WHERE user_id = 'user-1'`);
    expect(committed(DOWN_NOTHING).answer).toEqual(refusal("AUTH_FORBIDDEN", "not_a_participant"));
  });
});

describe("the table", () => {
  test("holds one row per member and group: ids, a key id, an epoch and the sealed bytes, with no clock and no device", () => {
    const cols = (
      db.prepare(`PRAGMA table_info(group_card_keys)`).all() as Array<{ name: string }>
    ).map(c => c.name);
    // MUTATION: an updated_at or a device column — a card write becomes a record of when which device was online.
    expect(cols).toEqual([
      "conversation_id",
      "user_id",
      "archive_key_id",
      "profile_epoch",
      "sealed",
    ]);
    stands(A);
    expect(() => stands(B)).toThrow(/UNIQUE|PRIMARY/);
    expect(() => stands({ ...A, profile_epoch: 0 }, "other")).toThrow(/CHECK/);
  });

  test("a sealed card is 568 characters of base64 and a key id 44, whatever they hold", () => {
    // The sizes the function admits (its own tests refuse every other one): 425 and 32 bytes.
    for (const c of [A, B]) {
      expect(c.sealed).toHaveLength(568);
      expect(Buffer.from(c.sealed, "base64")).toHaveLength(425);
      expect(c.archive_key_id).toHaveLength(44);
      expect(Buffer.from(c.archive_key_id, "base64")).toHaveLength(32);
    }
  });
});
