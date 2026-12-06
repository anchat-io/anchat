/**
 * `prune-message-bodies`, EXECUTED: the hard cap blanks
 * bodies past 30 days of a conversation that is not an archive — none exists on
 * the server — and its receipts pass deletes the receipts past a
 * body's life, a public group's included. Runs the
 * exact statements the function sends (tests/vectors/prune-message-bodies-ops.json,
 * written by serverless/prune-message-bodies/function_test.go) against
 * db/schema.server.sql, bound to (cutoff, batch size).
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
const OPS = JSON.parse(
  readFileSync(join(ROOT, "tests", "vectors", "prune-message-bodies-ops.json"), "utf8"),
) as Array<{ name: string; sql: string }>;
const sqlOf = (name: string) => OPS.find(o => o.name === name)!.sql;

const DAY = 86_400_000;
const NOW = Date.now();
const CUTOFF = NOW - 30 * DAY;

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});
afterEach(() => db.close());

function message(id: string, ts: number, model = "archive", body = `body-${id}`) {
  db.prepare(
    `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, crypto_model)
     VALUES (?, 'GROUP', 'x', 't', 't', ?) ON CONFLICT DO NOTHING`,
  ).run(`c-${model}`, model);
  db.prepare(
    `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at, server_timestamp)
     VALUES (?, ?, 's', ?, 't', ?)`,
  ).run(id, `c-${model}`, body, ts);
}
const bodies = () =>
  Object.fromEntries(
    (
      db.prepare(`SELECT message_id, encrypted_content FROM messages`).all() as Array<{
        message_id: string;
        encrypted_content: string;
      }>
    ).map(r => [r.message_id, r.encrypted_content]),
  );

it("blanks no body: every conversation the server holds is an archive, a public group's, never blanked", () => {
  message("a", CUTOFF - 3 * DAY);
  message("b", CUTOFF - 2 * DAY);
  message("young", NOW);

  // The hard cap's own rule stands (bodies past 30 days of a conversation that
  // is not an archive). Since migration 0212 there is none, and a private
  // conversation cannot be made — the schema's triggers — so it finds no row.
  const { bytes } = db.prepare(sqlOf("bytes")).get(CUTOFF, 2) as { bytes: number };
  expect(bytes).toBe(0);
  // MUTATION: the archive exemption dropped — a public group's history blanked.
  expect(Number(db.prepare(sqlOf("hard_cap")).run(CUTOFF, 2).changes)).toBe(0);
  expect(bodies()).toMatchObject({ a: "body-a", b: "body-b", young: "body-young" });
});

// The receipts pass: a receipt's `timestamp` is its
// message's `sent_at` in message-create's one spelling; the cutoff is the
// hard cap's 30 days in that spelling.
const iso = (ms: number) => new Date(ms).toISOString();
function receipt(id: string, ts: number) {
  db.prepare(
    `INSERT INTO message_receipts (receipt_id, message_id, conversation_id, user_id, status, timestamp)
     VALUES (?, ?, 'c', 's', 'SENT', ?)`,
  ).run(`${id}:s:sent`, id, iso(ts));
}
const receiptsLeft = () =>
  (
    db.prepare(`SELECT message_id FROM message_receipts ORDER BY message_id`).all() as Array<{
      message_id: string;
    }>
  ).map(r => r.message_id);

it("deletes the receipts past 30 days, oldest first, a batch at a time, and keeps a 29-day-old one", () => {
  // Not inserted oldest first: the order is the pass's, not the table's.
  receipt("d40", NOW - 40 * DAY);
  receipt("d31", NOW - 31 * DAY);
  receipt("d60", NOW - 60 * DAY);
  receipt("d29", NOW - 29 * DAY);
  receipt("edge", CUTOFF); // exactly 30 days: not older than them
  receipt("young", NOW);

  // MUTATION: the LIMIT dropped, or not the oldest first.
  expect(Number(db.prepare(sqlOf("receipts")).run(iso(CUTOFF), 2).changes)).toBe(2);
  expect(receiptsLeft()).toEqual(["d29", "d31", "edge", "young"]);
  expect(Number(db.prepare(sqlOf("receipts")).run(iso(CUTOFF), 2).changes)).toBe(1);
  expect(Number(db.prepare(sqlOf("receipts")).run(iso(CUTOFF), 2).changes)).toBe(0);
  // MUTATION: `<=` — a receipt deleted at exactly the horizon; or a longer horizon.
  expect(receiptsLeft()).toEqual(["d29", "edge", "young"]);
});

it("finds the receipts to delete through idx_receipts_timestamp (migration 0193)", () => {
  const plan = (
    db.prepare(`EXPLAIN QUERY PLAN ${sqlOf("receipts")}`).all(iso(CUTOFF), 500) as Array<{
      detail: string;
    }>
  )
    .map(r => r.detail)
    .join("\n");
  // MUTATION: the index dropped — every batch scans the table.
  expect(plan).toContain("USING COVERING INDEX idx_receipts_timestamp (timestamp<?)");
  expect(plan).not.toMatch(/SCAN message_receipts/);
});
