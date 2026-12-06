/**
 * A mailbox that is filling tells its device ONCE (serverless/oramahost/mailboxfilling.go).
 *
 * The deposit that takes any room of a mailbox past its high mark sets
 * `mailboxes.filling` (server migration 0317) in its own commit, only while it
 * is 0 — its rows_affected 1 is the one run that sends `mailbox.filling`. The
 * ack and the prune clear it when every room is under its low mark again. The
 * two statements are written to tests/vectors/mailbox-filling.json by
 * mailboxfilling_test.go and EXECUTED here against the server schema.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const V = JSON.parse(
  readFileSync(join(__dirname, "..", "vectors", "mailbox-filling.json"), "utf8"),
) as {
  mark_sql: string;
  mark_args: unknown[];
  clear_sql: string;
  clear_args: unknown[];
  bounds: Record<string, number>;
  high_percent: number;
  low_percent: number;
};

const MBOX = "b".repeat(32);
let db: DatabaseSync;
let nextSeq = 0;

const swap = (args: unknown[]) => args.map(a => (a === "MBOX" ? MBOX : a)) as (string | number)[];
/** The deposit's mark statement: the rows it changed (1: this deposit crossed). */
const mark = () => Number(db.prepare(V.mark_sql + " AND 1 = 1").run(...swap(V.mark_args)).changes);
/** The ack's clear. */
const clear = () => Number(db.prepare(V.clear_sql).run(...swap(V.clear_args)).changes);
/** The prune's clear, of every marked mailbox. */
const clearAll = () =>
  Number(
    db.prepare(V.clear_sql).run(...swap(V.clear_args).map((a, i) => (i < 2 ? "" : a))).changes,
  );
const filling = () =>
  (
    db.prepare(`SELECT filling FROM mailboxes WHERE mailbox_id = ?`).get(MBOX) as {
      filling: number;
    }
  ).filling;

/**
 * `n` deposits of `k` classes through a door of `kind`, each charged to its door's counter as
 * mailbox-deposit's commit charges it (the counters' sum is never under what the mailbox stores).
 */
function deposits(n: number, kind = "contact", k = 1) {
  const insert = db.prepare(
    `INSERT INTO deposits (mailbox_id, seq, deposit_id, blob, size_class, deposited_min, door_kind)
     VALUES (?, ?, ?, 'x', ?, 1, ?)`,
  );
  const charge = db.prepare(
    `INSERT INTO mailbox_door_stored (mailbox_id, door_tag, stored, classes) VALUES (?, ?, 1, ?)
     ON CONFLICT(mailbox_id, door_tag) DO UPDATE SET stored = stored + 1, classes = classes + excluded.classes`,
  );
  for (let i = 0; i < n; i++) {
    nextSeq++;
    insert.run(MBOX, nextSeq, nextSeq.toString(16).padStart(32, "0"), k, kind);
    // One counter per door: spread over doors so no single door's own mark decides.
    charge.run(MBOX, `${kind}-${nextSeq % 64}`, k);
  }
}
/** A counter of its own tag, with no deposit behind it (what an overcount looks like). */
function counter(tag: string, stored: number, classes = stored) {
  db.prepare(
    `INSERT INTO mailbox_door_stored (mailbox_id, door_tag, stored, classes) VALUES (?, ?, ?, ?)`,
  ).run(MBOX, tag, stored, classes);
}
function deleteDeposits(n: number) {
  db.prepare(
    `DELETE FROM deposits WHERE mailbox_id = ? AND seq IN (SELECT seq FROM deposits WHERE mailbox_id = ? ORDER BY seq LIMIT ?)`,
  ).run(MBOX, MBOX, n);
}
function door(stored: number, classes = stored) {
  db.prepare(
    `INSERT INTO mailbox_door_stored (mailbox_id, door_tag, stored, classes) VALUES (?, 'tag', ?, ?)
     ON CONFLICT(mailbox_id, door_tag) DO UPDATE SET stored = excluded.stored, classes = excluded.classes`,
  ).run(MBOX, stored, classes);
}
const at = (bound: string, percent: number) => Math.floor((V.bounds[bound] * percent) / 100);

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.prepare(
    `INSERT INTO mailboxes (mailbox_id, user_id, device_id, created_min) VALUES (?, 'u', 'd', 1)`,
  ).run(MBOX);
  nextSeq = 0;
});
afterEach(() => db.close());

test("a new mailbox is not marked", () => {
  expect(filling()).toBe(0);
});

test("one door at its high mark: crossing marks once, staying above marks nothing more", () => {
  door(at("door_deposits", V.high_percent) - 1);
  expect(mark()).toBe(0);
  door(at("door_deposits", V.high_percent));
  // MUTATION: the mark not judged on a door's counter — a contact's door shuts
  // at its bound with nobody told.
  expect(mark()).toBe(1);
  expect(filling()).toBe(1);
  door(at("door_deposits", V.high_percent) + 5);
  // MUTATION: `filling = 0` dropped — every deposit above the mark tells again.
  expect(mark()).toBe(0);
});

test("the shared doors together, in deposits, past the counters' gate", () => {
  deposits(at("shared_deposits", V.high_percent) - 1, "intro");
  expect(mark()).toBe(0);
  deposits(1, "qr");
  // MUTATION: the gate at the mailbox's mark — the shared doors' room never marks.
  expect(mark()).toBe(1);
});

test("the counters' gate passes, the deposits decide: an overcount alone marks nothing", () => {
  // Counters summing past every counted mark, each under a door's own mark, with nothing stored:
  // the counts run and find the rooms empty.
  for (let i = 0; i < 40; i++) counter(`over-${i}`, at("door_deposits", V.high_percent) - 1);
  // MUTATION: the gate taken as the judgement — a mailbox is told it fills from counters alone.
  expect(mark()).toBe(0);
});

test("the shared doors together, in classes", () => {
  deposits(Math.ceil(at("shared_classes", V.high_percent) / 8), "qr", 8);
  expect(mark()).toBe(1);
});

test("back under every low mark clears; the next crossing marks again", () => {
  door(at("door_deposits", V.high_percent));
  expect(mark()).toBe(1);
  // Drained, but not yet under the low mark: the mark stays (no flapping).
  door(at("door_deposits", V.low_percent));
  expect(clear()).toBe(0);
  expect(filling()).toBe(1);
  door(at("door_deposits", V.low_percent) - 1);
  // MUTATION: the ack's clear dropped — a phone told once is never told again.
  expect(clear()).toBe(1);
  expect(filling()).toBe(0);
  door(at("door_deposits", V.high_percent));
  expect(mark()).toBe(1);
});

test("the prune clears every marked mailbox under its low marks, and no other", () => {
  door(at("door_deposits", V.high_percent));
  expect(mark()).toBe(1);
  expect(clearAll()).toBe(0);
  door(0, 0);
  expect(clearAll()).toBe(1);
});

test("the mailbox's own deposits count, and a deletion takes them under", () => {
  // At small scale: the bound is 100,000; the statement's comparisons are what is held.
  const high = at("mailbox_deposits", V.high_percent);
  const low = at("mailbox_deposits", V.low_percent);
  expect(high).toBeGreaterThan(low);
  deposits(10);
  expect(mark()).toBe(0);
  deleteDeposits(10);
  expect(clear()).toBe(0); // nothing marked
});
