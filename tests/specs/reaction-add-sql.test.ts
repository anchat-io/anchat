/**
 * reaction.add's commit, EXECUTED.
 *
 * The exact statements serverless/reaction-add commits — written to
 * tests/vectors/reaction-add-ops.json by its vectors_test.go, which fails when
 * the code stops producing them — run against a real SQLite with
 * db/schema.server.sql.
 *
 * What each case holds is the rule: one reaction per (message, user), a new one
 * replacing the old; its event and the message owner's copy are the row as the
 * commit leaves it, the copy owed only to an owner who is not the reactor; an
 * id another reaction holds fails the commit at the change, and nothing is
 * written.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
/** The reactions' ids as the vectors send them — UUIDs (reaction-add). */
const R1 = "00000000-0000-4000-8000-000000000001";

interface Op {
  kind: "exec" | "query";
  sql: string;
  args?: unknown[];
}
const VECTORS = Object.fromEntries(
  (
    JSON.parse(readFileSync(join(ROOT, "tests", "vectors", "reaction-add-ops.json"), "utf8")) as {
      name: string;
      ops: Op[];
    }[]
  ).map(v => [v.name, v.ops]),
);

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, content_type, sent_at)
           VALUES ('m-1', 'c-1', 'user-2', 'x', 'TEXT', 't'), ('m-own', 'c-1', 'user-1', 'x', 'TEXT', 't')`);
  // The conversation and its members: every write here is an accepted,
  // current member's, judged in the commit.
  db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, status)
           VALUES ('c-1', 'GROUP', 'user-1', 't', 't', 'ACTIVE');
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
           VALUES ('c-1:user-1', 'c-1', 'user-1', 'ADMIN', 't', 'ACCEPTED'),
                  ('c-1:user-2', 'c-1', 'user-2', 'MEMBER', 't', 'ACCEPTED');`);
});
afterEach(() => db.close());

type Rows = Record<string, unknown>[];

/** One commit, as the host runs it: every statement in one transaction, rolled
 *  back whole when one fails — and then the index of the one that failed, and
 *  whether it broke a constraint (Orama's CONSTRAINT_VIOLATION). */
function run(ops: Op[]): { reads: Rows[] } | { failedAt: number; constraint: boolean } {
  const reads: Rows[] = [];
  db.exec("BEGIN");
  for (const [i, op] of ops.entries()) {
    try {
      const st = db.prepare(op.sql);
      const args = (op.args ?? []) as never[];
      if (op.kind === "query") reads.push(st.all(...args) as Rows);
      else st.run(...args);
    } catch (e) {
      db.exec("ROLLBACK");
      return { failedAt: i, constraint: /constraint failed/.test(String(e)) };
    }
  }
  db.exec("COMMIT");
  return { reads };
}

const committed = (ops: Op[]) => {
  const r = run(ops);
  if ("failedAt" in r) throw new Error(`statement ${r.failedAt} failed`);
  return r.reads;
};
const all = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...(args as never[])) as Rows;
const one = (sql: string, ...args: unknown[]) => all(sql, ...args)[0];
const json = (v: unknown) => JSON.parse(String(v)) as Record<string, unknown>;
/** The answer the commit's own read of its record holds. */
const answer = (reads: Rows[]) => json(reads[reads.length - 1][0]?.answer);

const recordIndex = (ops: Op[]) =>
  ops.findIndex(o => o.sql.includes("INSERT INTO idempotency_log"));

test("a reaction lands at the conversation's seq, and the message's owner is owed a copy", () => {
  committed(VECTORS["react r-1"]);

  expect(all(`SELECT reaction_id, emoji, server_seq FROM message_reactions`)).toEqual([
    { reaction_id: R1, emoji: "👍", server_seq: 1 },
  ]);
  const ev = json(one(`SELECT data FROM events WHERE topic = 'conversation/c-1'`)?.data);
  expect(ev).toMatchObject({
    reaction_id: R1,
    message_id: "m-1",
    conversation_id: "c-1",
    user_id: "user-1",
    server_seq: 1,
  });
  const copies = all(`SELECT topic, seq, type, data FROM events WHERE topic != 'conversation/c-1'`);
  expect(copies.map(c => [c.topic, c.seq, c.type])).toEqual([
    ["user/user-2/feed", 1, "reaction.added"],
  ]);
  expect(json(copies[0].data)).toMatchObject({ reaction_id: R1, emoji: "👍", server_seq: 1 });
  expect(all(`SELECT part, topic, kind, event_type, data FROM fanout_owed ORDER BY topic`)).toEqual(
    [
      // The conversation's own wake, owed by the commit itself.
      {
        part: "#home",
        topic: "conversation/c-1",
        kind: "wake",
        event_type: "reaction.added",
        data: "",
      },
      { part: "", topic: "user/user-2/feed", kind: "wake", event_type: "reaction.added", data: "" },
    ],
  );
});

test("a new reaction replaces the reactor's earlier one on the message, announced as the row now stands", () => {
  db.exec(`INSERT INTO message_reactions (reaction_id, message_id, user_id, emoji, created_at)
           VALUES ('r-0', 'm-1', 'user-1', '😂', 'earlier')`);

  committed(VECTORS["react r-1"]);

  expect(all(`SELECT reaction_id, emoji FROM message_reactions`)).toEqual([
    { reaction_id: R1, emoji: "👍" },
  ]);
});

test("a reaction on one's own message owes no copy", () => {
  const ops = VECTORS["react r-1"].map(op => ({
    ...op,
    args: op.args?.map(a => (a === "m-1" ? "m-own" : a)),
  }));

  committed(ops);

  // Only the conversation's own wake: no copy.
  expect(all(`SELECT part, topic, kind FROM fanout_owed`)).toEqual([
    { part: "#home", topic: "conversation/c-1", kind: "wake" },
  ]);
  expect(all(`SELECT type FROM events`)).toEqual([{ type: "reaction.added" }]);
});

test("an id another reaction holds fails the commit at the change, and nothing is written", () => {
  db.exec(`INSERT INTO message_reactions (reaction_id, message_id, user_id, emoji, created_at)
           VALUES ('${R1}', 'm-other', 'user-3', '❤️', 'earlier')`);
  const ops = VECTORS["react r-1"];

  const r = run(ops);

  expect("failedAt" in r && r.constraint).toBe(true);
  expect("failedAt" in r && r.failedAt).toBeGreaterThan(recordIndex(ops));
  expect(all(`SELECT user_id FROM message_reactions`)).toEqual([{ user_id: "user-3" }]);
  expect(all(`SELECT * FROM idempotency_log`)).toEqual([]);
  expect(all(`SELECT * FROM events`)).toEqual([]);
});

describe("the reactor's right, judged in the commit", () => {
  const refusal = (reads: Rows[]) =>
    (answer(reads).error as { code: string; details: { reason: string } }) ?? null;
  const wroteNothing = () => {
    expect(all(`SELECT reaction_id FROM message_reactions`)).toEqual([]);
    expect(all(`SELECT type FROM events`)).toEqual([]);
    expect(all(`SELECT topic FROM fanout_owed`)).toEqual([]);
  };

  test("a member removed after the early read reacts nothing and is told so", () => {
    db.exec(`UPDATE conversation_participants SET left_at = 't2' WHERE user_id = 'user-1'`);

    const reads = committed(VECTORS["react r-1"]);

    expect(refusal(reads)).toMatchObject({
      code: "AUTH_FORBIDDEN",
      details: { reason: "not_a_participant" },
    });
    wroteNothing();
  });

  test("a join requester — a PENDING row, never admitted — is no member", () => {
    db.exec(`UPDATE conversation_participants SET acceptance_status = 'PENDING', requested_by = 'user-1'
             WHERE user_id = 'user-1'`);

    const reads = committed(VECTORS["react r-1"]);

    expect(refusal(reads)).toMatchObject({ details: { reason: "not_a_participant" } });
    wroteNothing();
  });

  test("a member reacts in a read-only room: reading and reacting stay theirs", () => {
    // c-1 becomes a room of g-1 closed to members; user-1 is a plain member
    // of the group.
    db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, status)
             VALUES ('g-1', 'GROUP', 'user-9', 't', 't', 'ACTIVE');
             INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
             VALUES ('g-1:user-1', 'g-1', 'user-1', 'MEMBER', 't', 'ACCEPTED');
             UPDATE conversation_participants SET role = 'MEMBER' WHERE participant_id = 'c-1:user-1';
             INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at, posting_admins_only)
             VALUES ('room-1', 'c-1', 'g-1', 'Announcements', 'user-9', 't', 1);`);

    const reads = committed(VECTORS["react r-1"]);

    // MUTATION: the posting rule added to reaction-add's guard — a member of a
    // read-only room can no longer react.
    expect(refusal(reads)).toBeNull();
    expect(all(`SELECT reaction_id, user_id FROM message_reactions`)).toEqual([
      { reaction_id: R1, user_id: "user-1" },
    ]);
  });

  test("no statement of the reaction names a DM or a person's block", () => {
    // MUTATION: the DM block term brought back into the guard — a table the
    // server no longer has, for a conversation kind it no longer holds.
    for (const op of VECTORS["react r-1"]) {
      expect({ sql: op.sql, dm: /DIRECT|user_blocks/.test(op.sql) }).toEqual({
        sql: op.sql,
        dm: false,
      });
    }
  });
});
