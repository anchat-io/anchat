/**
 * join-request.reject's commit, EXECUTED.
 *
 * The exact statements serverless/join-request-reject commits — written to
 * tests/vectors/join-request-reject-ops.json by its vectors_test.go, which
 * fails when the code stops producing them — run against a real SQLite with
 * db/schema.server.sql, a commit failing as the host fails it: whole.
 *
 * What each case holds is the rule: a pending request is declined, at the
 * conversation's seq, and the decline is owed to the requester's inbox and the
 * group's ADMINS' topic — never the conversation's topic, which every member
 * syncs (a request is admins-only data); a request no longer
 * pending — approved, withdrawn, declined — is not touched, and nothing is
 * announced; sent twice, it commits once.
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
      readFileSync(join(ROOT, "tests", "vectors", "join-request-reject-ops.json"), "utf8"),
    ) as { name: string; ops: Op[] }[]
  ).map(v => [v.name, v.ops]),
);

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, status)
           VALUES ('g1', 'GROUP', 'admin-1', 't', 't', 'ACTIVE');
           INSERT INTO users (user_id, created_at, updated_at)
           VALUES ('admin-1', 't', 't'), ('admin-2', 't', 't'), ('M', 't', 't'),
                  ('user-2', 't', 't'), ('GONE', 't', 't');
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
           VALUES ('g1:admin-1', 'g1', 'admin-1', 'OWNER', 't', 'ACCEPTED'),
                  ('g1:admin-2', 'g1', 'admin-2', 'ADMIN', 't', 'ACCEPTED'),
                  ('g1:M', 'g1', 'M', 'MEMBER', 't', 'ACCEPTED');
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status)
           VALUES ('g1:GONE', 'g1', 'GONE', 'ADMIN', 't', 't', 'ACCEPTED');
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, requested_by)
           VALUES ('p-2', 'g1', 'user-2', 'MEMBER', 't', 'PENDING', 'user-2');`);
});
afterEach(() => db.close());

type Rows = Record<string, unknown>[];

function run(
  ops: Op[],
): { reads: Rows[]; affected: number[] } | { failedAt: number; constraint: boolean } {
  const reads: Rows[] = [];
  const affected: number[] = [];
  db.exec("BEGIN");
  for (const [i, op] of ops.entries()) {
    try {
      const st = db.prepare(op.sql);
      const args = (op.args ?? []) as never[];
      if (op.kind === "query") reads.push(st.all(...args) as Rows);
      else affected.push(Number(st.run(...args).changes));
    } catch (e) {
      db.exec("ROLLBACK");
      return { failedAt: i, constraint: /constraint failed/.test(String(e)) };
    }
  }
  db.exec("COMMIT");
  return { reads, affected };
}

const committed = (ops: Op[]) => {
  const r = run(ops);
  if ("failedAt" in r) throw new Error(`statement ${r.failedAt} failed`);
  return r;
};
const all = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...(args as never[])) as Rows;
const one = (sql: string, ...args: unknown[]) => all(sql, ...args)[0];
const json = (v: unknown) => JSON.parse(String(v)) as Record<string, unknown>;
const requester = () =>
  one(
    `SELECT acceptance_status, left_at, server_seq FROM conversation_participants WHERE user_id = 'user-2'`,
  );

describe("a reject of a pending request", () => {
  test("declines it at the conversation's seq, and owes the row as written to the requester and the admins' topic", () => {
    db.exec(`INSERT INTO event_seq (topic, next_seq) VALUES ('conversation/g1', 6)`);

    committed(VECTORS["reject user-2"]);

    expect(requester()).toEqual({
      acceptance_status: "DECLINED",
      left_at: "2026-10-23T10:00:00.000Z",
      server_seq: 7,
    });
    // The conversation's seq is the row's version; its topic carries nothing.
    expect(all(`SELECT * FROM events WHERE topic = 'conversation/g1'`)).toEqual([]);
    const rec = one(`SELECT applied, server_seq, answer FROM idempotency_log`);
    expect(rec).toMatchObject({ applied: 1, server_seq: 7 });
    expect(json(rec?.answer)).toEqual({ result: { server_seq: 7 } });

    expect(all(`SELECT * FROM fanout_owed WHERE part = '#home'`)).toEqual([]);
    const owed = all(`SELECT topic, kind, event_type, data FROM fanout_owed ORDER BY topic`);
    // The admins' topic (every owner and admin, one promoted later included) and
    // the requester — never an admin's own inbox, never a member. Each copy is
    // appended in the commit; the row left is the wake sent after it.
    expect(owed.map(o => `${o.kind}|${o.topic}|${o.event_type}|${o.data}`)).toEqual([
      "wake|group/g1/admins|join-request.rejected|",
      "wake|user/user-2/requests|join-request.rejected-self|",
    ]);
    const copies = all(`SELECT topic, seq, type, data FROM events ORDER BY topic`);
    expect(copies.map(c => `${c.topic}|${c.seq}|${c.type}`)).toEqual([
      "group/g1/admins|1|join-request.rejected",
      "user/user-2/requests|1|join-request.rejected-self",
    ]);
    for (const c of copies)
      expect(json(c.data)).toMatchObject({
        user_id: "user-2",
        acceptance_status: "DECLINED",
        left_at: "2026-10-23T10:00:00.000Z",
        server_seq: 7,
      });
  });

  test("sent again over the first, fails whole at its record", () => {
    committed(VECTORS["reject user-2"]);

    const again = run(VECTORS["reject user-2"]);

    expect("failedAt" in again && again.constraint).toBe(true);
    // The admins' topic's copy and the requester's, once.
    expect(all(`SELECT * FROM events`)).toHaveLength(2);
    expect(all(`SELECT * FROM fanout_owed`)).toHaveLength(2);
  });
});

describe("a reject names no admin", () => {
  test("one topic, whoever the admins are — a pending admin's inbox neither", () => {
    db.exec(`INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
             VALUES ('g1:PA', 'g1', 'PA', 'ADMIN', 't', 'PENDING')`);

    committed(VECTORS["reject user-2"]);

    // Who reads the admins' topic is judged at each read (sync-deltas).
    expect(all(`SELECT DISTINCT topic FROM fanout_owed ORDER BY topic`).map(r => r.topic)).toEqual([
      "group/g1/admins",
      "user/user-2/requests",
    ]);
  });
});

describe("a reject of a request no longer pending writes its refusal and nothing else", () => {
  test.each([
    [
      "approved since",
      `UPDATE conversation_participants SET acceptance_status = 'ACCEPTED' WHERE user_id = 'user-2'`,
    ],
    [
      "withdrawn by the requester",
      `UPDATE conversation_participants SET left_at = 'w' WHERE user_id = 'user-2'`,
    ],
    [
      "declined already",
      `UPDATE conversation_participants SET acceptance_status = 'DECLINED', left_at = 'd' WHERE user_id = 'user-2'`,
    ],
    ["never made", `DELETE FROM conversation_participants WHERE user_id = 'user-2'`],
  ])("%s", (_, state) => {
    db.exec(state);
    const before = requester();

    committed(VECTORS["reject user-2"]);

    expect(requester()).toEqual(before);
    const rec = one(`SELECT applied, server_seq, answer FROM idempotency_log`);
    expect(rec).toMatchObject({ applied: 0, server_seq: null });
    expect(json(rec?.answer)).toMatchObject({
      error: { code: "CONFLICT", details: { reason: "not_pending" } },
    });
    expect(all(`SELECT * FROM event_seq`)).toEqual([]);
    expect(all(`SELECT * FROM events`)).toEqual([]);
    expect(all(`SELECT * FROM fanout_owed`)).toEqual([]);
  });
});

// The caller is an owner or admin as the commit starts, not only
// at the read before it. Demoted or gone since, the reject declines nobody and is
// refused by name.
describe("the caller's role is asked in the commit", () => {
  test.each([
    ["demoted", `UPDATE conversation_participants SET role = 'MEMBER' WHERE user_id = 'admin-1'`],
    ["gone", `UPDATE conversation_participants SET left_at = 'g' WHERE user_id = 'admin-1'`],
  ])("an admin %s after the read declines nobody", (_, state) => {
    db.exec(state);
    const before = requester();

    committed(VECTORS["reject user-2"]);

    // MUTATION: the role dropped from the guard — the read is the only gate.
    expect(requester()).toEqual(before);
    const rec = one(`SELECT applied, answer FROM idempotency_log`);
    expect(rec?.applied).toBe(0);
    expect(json(rec?.answer)).toMatchObject({
      error: { code: "AUTH_FORBIDDEN", retryable: false, details: { reason: "not_an_admin" } },
    });
    expect(all(`SELECT * FROM events`)).toEqual([]);
  });
});
