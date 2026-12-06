/**
 * What a delete's erase of a message's events costs — the statement message-delete commits,
 * read from its vector
 * (tests/vectors/message-delete-ops.json), on a real SQLite with
 * db/schema.server.sql and one topic of 20,000 events.
 *
 * `events` has one key, (topic, seq); a body's message id is inside `data`. So
 * the erase is bounded by the key: the topic, and the seq from the message's
 * position (`created_seq`, where its `message.new` stands — every later event of
 * it is after it). It reads that range, never the topic's whole week. No
 * expression index: it would be computed on every insert of every event (the
 * hottest write the namespace has) to serve a delete, and a vanish names a
 * sender, not a message, so it would need a second one.
 *
 * The plan is the contract (deterministic): a range on the key. The timings are
 * logged for the report, never asserted.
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
const DELETE_OPS = (
  JSON.parse(readFileSync(join(ROOT, "tests", "vectors", "message-delete-ops.json"), "utf8")) as {
    name: string;
    ops: Op[];
  }[]
).find(v => v.name === "delete m-1")!.ops;
const ERASE = DELETE_OPS.find(o => o.sql.startsWith("UPDATE events SET data"))!;
const EVENTS = 20_000;
const BODY = "x".repeat(1024);

let db: DatabaseSync;
beforeAll(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  const ins = db.prepare(
    `INSERT INTO events (topic, seq, type, data, server_timestamp) VALUES ('conversation/c-1', ?, ?, ?, 1)`,
  );
  db.exec("BEGIN");
  for (let seq = 1; seq <= EVENTS; seq++) {
    const id = `m-${seq}`;
    ins.run(
      seq,
      seq % 10 === 0 ? "reaction.added" : "message.new",
      JSON.stringify({
        message_id: id,
        conversation_id: "c-1",
        sender_id: seq % 2 ? "user-1" : "alice",
        encrypted_content: BODY,
        created_seq: seq,
        server_seq: seq,
        deleted_at: null,
      }),
    );
  }
  db.exec("COMMIT");
  db.exec(`INSERT INTO idempotency_log (key, op, request_digest, applied, server_seq, answer, created_at)
           VALUES ('${String(ERASE.args![3])}', 'message.delete', 'd', 1, 1, '{}', 0)`);
});
afterAll(() => db.close());

/** The erase of message `m-<seq>`, as the delete commits it, its args rebound. */
function eraseOf(seq: number): unknown[] {
  db.prepare(
    `INSERT OR REPLACE INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at, created_seq)
     VALUES (?, 'c-1', 'user-1', '', 't', ?)`,
  ).run(`m-${seq}`, seq);
  // Args: deleted_at, topic, the message (its position), the record key…, the message (match).
  return ERASE.args!.map(a => (a === "m-1" ? `m-${seq}` : a));
}
function timed(sql: string, args: unknown[]): { ms: number; changes: number } {
  db.exec("BEGIN");
  const t0 = process.hrtime.bigint();
  const changes = Number(db.prepare(sql).run(...(args as never[])).changes);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  db.exec("ROLLBACK");
  return { ms, changes };
}

it("reads a range of the key: the topic, from the message's position", () => {
  const plan = db
    .prepare(`EXPLAIN QUERY PLAN ${ERASE.sql}`)
    .all(...(eraseOf(19_991) as never[])) as { detail: string }[];
  const main = plan.map(p => p.detail).find(d => /\bevents\b/.test(d) && !/messages/.test(d));
  // MUTATION: the seq bound dropped - `SEARCH events USING PRIMARY KEY (topic=?)`, the whole topic.
  expect(main).toMatch(/^SEARCH events USING (INDEX \w+|PRIMARY KEY) \(topic=\? AND seq>\?\)$/);
});

it("erases exactly the message's events, and measures what it costs", () => {
  // The same statement without the bound (its one `?` kept, so the args hold).
  const bound =
    "seq >= (SELECT COALESCE(MIN(COALESCE(created_seq, 0)), 0) FROM messages WHERE message_id IN (?))";
  const unbounded = ERASE.sql.replace(bound, "? IS NOT NULL");
  expect(unbounded).not.toBe(ERASE.sql);
  const recent = timed(ERASE.sql, eraseOf(19_991));
  const old = timed(ERASE.sql, eraseOf(101));
  const whole = timed(unbounded, eraseOf(101));
  expect([recent.changes, old.changes, whole.changes]).toEqual([1, 1, 1]);
  console.info(
    `[event erase, ${EVENTS} events of ~1 KiB on one topic] ` +
      `recent message (9 events after it): ${recent.ms.toFixed(2)} ms; ` +
      `oldest message (whole week after it): ${old.ms.toFixed(2)} ms; ` +
      `unbounded (the topic, the first form): ${whole.ms.toFixed(2)} ms`,
  );
});
