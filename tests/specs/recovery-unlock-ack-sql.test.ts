/**
 * recovery.unlock-ack's commit, EXECUTED.
 *
 * The exact statements serverless/recovery-unlock-ack commits — written to
 * tests/vectors/recovery-unlock-ack-ops.json by its vectors_test.go, which
 * fails when the code stops producing them — run against a real SQLite with
 * db/schema.server.sql, a commit failing as the host fails it: whole, at the
 * statement that failed.
 *
 * What each case holds: the acknowledgement is an event on the caller's
 * ACCOUNT topic at the topic's next seq, carrying the seq it acknowledges; its
 * record answers that; the topic is owed its wake in the same commit; and the
 * same request sent again fails whole at its record (the function answers it
 * from the record before it ever gets here). The seq bound and the device are
 * the function's own reads, held in its Go tests.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
const TOPIC = "user/user-1/account";

interface Op {
  kind: "exec" | "query";
  sql: string;
  args?: unknown[];
}
const VECTORS = Object.fromEntries(
  (
    JSON.parse(
      readFileSync(join(ROOT, "tests", "vectors", "recovery-unlock-ack-ops.json"), "utf8"),
    ) as { name: string; ops: Op[] }[]
  ).map(v => [v.name, v.ops]),
);

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});
afterEach(() => db.close());

type Rows = Record<string, unknown>[];

/** One commit, as the host runs it: every statement in one transaction, rolled back whole when one fails. */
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
  return r;
};
const all = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...(args as never[])) as Rows;
const json = (v: unknown) => JSON.parse(String(v)) as Record<string, unknown>;

describe("recovery.unlock-ack", () => {
  test("an acknowledgement is an event on the account topic at its next seq, answered at that seq", () => {
    const { reads } = committed(VECTORS["acknowledge through 3"]);

    const ev = all(`SELECT seq, type, data FROM events WHERE topic = '${TOPIC}'`);
    expect(ev.map(e => [e.seq, e.type])).toEqual([[1, "recovery.unlock_acknowledged"]]);
    expect(json(ev[0].data)).toEqual({ through_seq: 3 });
    expect(reads[reads.length - 1][0]).toMatchObject({ applied: 1, server_seq: 1 });
    expect(json(all(`SELECT answer FROM idempotency_log`)[0].answer)).toEqual({
      result: { through_seq: 3, server_seq: 1 },
    });
  });

  test("the account topic is owed its wake in the same commit", () => {
    committed(VECTORS["acknowledge through 3"]);

    expect(all(`SELECT part, topic, kind, event_type, data FROM fanout_owed`)).toEqual([
      {
        part: "#home",
        topic: TOPIC,
        kind: "wake",
        event_type: "recovery.unlock_acknowledged",
        data: "",
      },
    ]);
  });

  test("a later acknowledgement is the topic's next event, not a rewrite of the first", () => {
    committed(VECTORS["acknowledge through 3"]);
    committed(VECTORS["acknowledge through 5"]);

    const ev = all(`SELECT seq, data FROM events WHERE topic = '${TOPIC}' ORDER BY seq`);
    expect(ev.map(e => [e.seq, json(e.data).through_seq])).toEqual([
      [1, 3],
      [2, 5],
    ]);
  });

  test("the same request sent again fails whole at its record and writes no second event", () => {
    committed(VECTORS["acknowledge through 3"]);
    const ops = VECTORS["acknowledge through 3"];

    expect(run(ops)).toEqual({
      failedAt: ops.findIndex(o => o.sql.includes("INSERT INTO idempotency_log")),
      constraint: true,
    });
    expect(all(`SELECT * FROM events`)).toHaveLength(1);
  });
});
