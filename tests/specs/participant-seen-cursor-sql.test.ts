/**
 * participant.seen-cursor's commit, EXECUTED.
 *
 * serverless/participant-seen-cursor/function_test.go holds the commit's shape;
 * these run the exact statements it commits — written to
 * tests/vectors/participant-seen-cursor-ops.json by
 * serverless/participant-seen-cursor/vectors_test.go, which fails when the code
 * stops producing them — against a real SQLite with db/schema.server.sql.
 *
 * What it holds: an advance that moves a watermark commits it with its event at
 * its seq; one that moves neither (another device got further) is refused in
 * its commit — no seq, no event — and answered done; a watermark never moves
 * back, nor moves for a column the request did not name, nor for another
 * member.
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
      readFileSync(join(ROOT, "tests", "vectors", "participant-seen-cursor-ops.json"), "utf8"),
    ) as { name: string; ops: Op[] }[]
  ).map(v => [v.name, v.ops]),
);

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO conversation_participants
             (participant_id, conversation_id, user_id, role, joined_at, last_seen_reaction_at, last_seen_mention_at)
           VALUES ('c1:U', 'c1', 'U', 'MEMBER', 't', 'T1', 'T1'),
                  -- Another member's watermarks, never this caller's to move.
                  ('c1:M', 'c1', 'M', 'MEMBER', 't', 'T0', 'T0')`);
});
afterEach(() => db.close());

type Rows = Record<string, unknown>[];

/** One commit, as the host runs it: every statement in one transaction, rolled
 *  back whole when one fails — and then the index of the one that failed, and
 *  whether it broke a constraint (Orama's CONSTRAINT_VIOLATION). */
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
const seenOf = (user: string) =>
  all(
    `SELECT last_seen_reaction_at AS r, last_seen_mention_at AS m FROM conversation_participants
       WHERE conversation_id = 'c1' AND user_id = ?`,
    user,
  )[0];
const record = (reads: Rows[]) => reads[reads.length - 1][0];

describe("participant.seen-cursor", () => {
  test("an advance moves the watermark, with its event at its seq on the caller's feed", () => {
    const { reads } = committed(VECTORS["reaction to T2"]);

    expect(seenOf("U")).toEqual({ r: "T2", m: "T1" });
    expect(seenOf("M")).toEqual({ r: "T0", m: "T0" });
    const ev = all(`SELECT topic, seq, type, data FROM events`);
    expect(ev.map(e => [e.topic, e.seq, e.type])).toEqual([
      ["user/U/feed", 1, "participant.seen-cursor.advanced"],
    ]);
    expect(JSON.parse(String(ev[0].data))).toMatchObject({
      conversation_id: "c1",
      user_id: "U",
      last_seen_reaction_at: "T2",
    });
    expect(record(reads)?.applied).toBe(1);
    expect(JSON.parse(String(record(reads)?.answer))).toEqual({
      result: { advanced: true, server_seq: 1 },
    });
  });

  test("a stale advance is refused in its commit: no write, no seq, no event — answered done, not advanced", () => {
    const { reads } = committed(VECTORS["reaction to T0"]);

    expect(seenOf("U")).toEqual({ r: "T1", m: "T1" });
    expect(all(`SELECT * FROM event_seq`)).toEqual([]);
    expect(all(`SELECT * FROM events`)).toEqual([]);
    expect(record(reads)?.applied).toBe(0);
    expect(JSON.parse(String(record(reads)?.answer))).toEqual({ result: { advanced: false } });
  });

  test("the same value again is refused: the first advance already announced it", () => {
    committed(VECTORS["reaction to T2"]);
    db.exec(`DELETE FROM idempotency_log`); // as another outbox row with the same values would find it

    const { reads } = committed(VECTORS["reaction to T2"]);

    expect(record(reads)?.applied).toBe(0);
    expect(all(`SELECT * FROM events`)).toHaveLength(1);
  });

  test("one watermark that advances carries the commit; the other never moves back", () => {
    committed(VECTORS["reaction T0 mention T2"]);

    expect(seenOf("U")).toEqual({ r: "T1", m: "T2" });
    expect(all(`SELECT seq FROM events WHERE topic = 'user/U/feed'`)).toEqual([{ seq: 1 }]);
  });

  test("an advance in a conversation the caller has no row in moves nothing", () => {
    const { reads } = committed(VECTORS["reaction to T2 in c2"]);

    expect(record(reads)?.applied).toBe(0);
    expect(all(`SELECT * FROM events`)).toEqual([]);
  });

  test("sent again over the first, it fails whole at its record", () => {
    committed(VECTORS["reaction to T2"]);
    const ops = VECTORS["reaction to T2"];

    const again = run(ops);

    expect(again).toEqual({
      failedAt: ops.findIndex(o => o.sql.includes("INSERT INTO idempotency_log")),
      constraint: true,
    });
    expect(all(`SELECT * FROM events`)).toHaveLength(1);
  });
});
