/**
 * `prune-events-log`, EXECUTED.
 *
 * The Go test holds the statements' text; text cannot show what a DELETE removes
 * or where a watermark lands. This runs the exact statements the function sends
 * — written to tests/vectors/prune-events-log-ops.json by
 * serverless/prune-events-log/function_test.go, which fails when the code stops
 * producing them — against db/schema.server.sql, a batch at a time as the run
 * sends them: each batch one transaction of the watermark and the delete, both
 * bound to (cutoff, batch size), with the size read just before it.
 *
 * What it must hold: the topic's watermark is the highest seq removed from it;
 * everything at or below the watermark is gone and nothing above it — after
 * EVERY batch, not only at the end; a seq hole moves nothing; the watermark
 * never moves down; a topic with only recent events is untouched; an event with
 * no seq row is kept and never holds a batch; the size read is the size of what
 * the batch removes. And the backfill gives topics pruned before the column
 * existed the old rule's verdict, once, so no cursor in already-pruned history
 * is answered "no gap".
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
const OPS = JSON.parse(
  readFileSync(join(ROOT, "tests", "vectors", "prune-events-log-ops.json"), "utf8"),
) as Array<{ name: "advance" | "delete" | "bytes"; sql: string }>;
const sqlOf = (name: string) => OPS.find(o => o.name === name)!.sql;

const DAY_MS = 86_400_000;
const NOW = Date.now();
const CUTOFF = NOW - 7 * DAY_MS;
const OLD = NOW - 8 * DAY_MS;
const NEW = NOW - 1 * DAY_MS;

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});
afterEach(() => db.close());

/** A topic whose seqs 1..next were allocated; `events` maps seq → server_timestamp. */
function topic(name: string, next: number, events: Record<number, number>): void {
  db.prepare(`INSERT INTO event_seq (topic, next_seq) VALUES (?, ?)`).run(name, next);
  for (const [seq, ts] of Object.entries(events)) {
    db.prepare(
      `INSERT INTO events (topic, seq, type, data, server_timestamp) VALUES (?, ?, 't', '{}', ?)`,
    ).run(name, Number(seq), ts);
  }
}

/** One batch, as the run sends it: the size read, then one transaction. */
function batch(limit: number): { deleted: number; bytes: number } {
  const { bytes } = db.prepare(sqlOf("bytes")).get(CUTOFF, limit) as { bytes: number };
  db.exec("BEGIN");
  try {
    db.prepare(sqlOf("advance")).run(CUTOFF, limit);
    const deleted = Number(db.prepare(sqlOf("delete")).run(CUTOFF, limit).changes);
    db.exec("COMMIT");
    return { deleted, bytes };
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** Batches until one comes back short, as the run does; the invariant after each. */
function prune(limit = 500): number {
  let total = 0;
  for (;;) {
    const { deleted } = batch(limit);
    total += deleted;
    everyTopicHoldsItsWatermark();
    if (deleted < limit) return total;
  }
}

/** Everything at or below a topic's watermark is gone. */
function everyTopicHoldsItsWatermark(): void {
  const left = db
    .prepare(
      `SELECT e.topic, e.seq FROM events e JOIN event_seq s ON s.topic = e.topic
        WHERE e.seq <= s.pruned_through`,
    )
    .all();
  expect(left).toEqual([]);
}
const watermark = (t: string) =>
  (db.prepare(`SELECT pruned_through AS w FROM event_seq WHERE topic = ?`).get(t) as { w: number })
    .w;
const seqs = (t: string) =>
  (
    db.prepare(`SELECT seq FROM events WHERE topic = ? ORDER BY seq`).all(t) as { seq: number }[]
  ).map(r => r.seq);

it("records the highest seq it removed and removes exactly what the watermark covers", () => {
  topic("t/a", 6, { 1: OLD, 2: OLD, 3: OLD, 4: NEW, 5: NEW });

  const deleted = prune();

  // MUTATION: a watermark that is not advanced leaves sync-deltas blind to the prune.
  expect(watermark("t/a")).toBe(3);
  // MUTATION: deleting by the clock a second time can remove a row the watermark does not cover.
  expect(seqs("t/a")).toEqual([4, 5]);
  expect(deleted).toBe(3);
});

it("a seq hole moves nothing: the watermark is a seq that was deleted, not one that was skipped", () => {
  // Seqs 1 and 2 were allocated by writes that applied nowhere (no event); 3
  // was pruned; 4 and 5 remain. A cursor at 3 has missed nothing.
  topic("t/hole", 6, { 3: OLD, 4: NEW, 5: NEW });

  prune();

  // MUTATION: next_seq or MIN(seq)-1 as the watermark reads the hole as a prune.
  expect(watermark("t/hole")).toBe(3);

  // A topic whose only holes are after what was kept prunes nothing at all.
  topic("t/clean", 9, { 5: NEW, 8: NEW });
  prune();
  expect(watermark("t/clean")).toBe(0);
  expect(seqs("t/clean")).toEqual([5, 8]);
});

it("never moves the watermark down, and keeps it when nothing new is old enough", () => {
  topic("t/b", 6, { 4: NEW, 5: NEW });
  db.prepare(`UPDATE event_seq SET pruned_through = 3 WHERE topic = 't/b'`).run();

  prune();

  // MUTATION: assigning the subquery instead of MAX(.., ..) resets it to NULL/0.
  expect(watermark("t/b")).toBe(3);
  expect(seqs("t/b")).toEqual([4, 5]);

  // And with older events appearing later (a lower seq still stamped OLD),
  // the watermark only rises.
  db.prepare(
    `INSERT INTO events (topic, seq, type, data, server_timestamp) VALUES ('t/b', 2, 't', '{}', ?)`,
  ).run(OLD);
  prune();
  expect(watermark("t/b")).toBe(3);
  expect(seqs("t/b")).toEqual([4, 5]);
});

it("an event stamped recent below an old one goes with it; one above stays", () => {
  // Timestamps are not exactly monotone in seq. 'Pruned through W' means
  // everything at or below W is gone, so a cursor's verdict is exact.
  topic("t/skew", 5, { 1: OLD, 2: NEW, 3: OLD, 4: NEW });

  prune();

  expect(watermark("t/skew")).toBe(3);
  expect(seqs("t/skew")).toEqual([4]);
});

it("touches only the topics that have something old, and leaves others' events alone", () => {
  topic("t/old", 3, { 1: OLD, 2: OLD });
  topic("t/new", 3, { 1: NEW, 2: NEW });

  prune();

  expect(watermark("t/old")).toBe(2);
  expect(seqs("t/old")).toEqual([]);
  // MUTATION: an UPDATE without its WHERE sets every topic's watermark.
  expect(watermark("t/new")).toBe(0);
  expect(seqs("t/new")).toEqual([1, 2]);
});

it("keeps events of a topic that has no event_seq row (nothing to anchor a watermark to)", () => {
  db.prepare(
    `INSERT INTO events (topic, seq, type, data, server_timestamp) VALUES ('t/orphan', 1, 't', '{}', ?)`,
  ).run(OLD);

  prune();

  // Every writer allocates through event_seq; an event with no row is a bug
  // somewhere else, and deleting it unrecorded would be a gap nobody can see.
  expect(seqs("t/orphan")).toEqual([1]);
});

it("a batch at a time, the oldest first, each leaving the watermark exact", () => {
  topic("t/a", 6, { 1: OLD, 2: OLD + 1, 3: OLD + 2, 4: OLD + 3, 5: NEW });
  topic("t/b", 3, { 1: OLD + 4, 2: NEW });

  // The first batch of two takes t/a's two oldest and nothing more.
  expect(batch(2).deleted).toBe(2);
  expect(watermark("t/a")).toBe(2);
  expect(seqs("t/a")).toEqual([3, 4, 5]);
  // MUTATION: a LIMIT dropped from either statement prunes the whole backlog in one commit.
  expect(seqs("t/b")).toEqual([1, 2]);
  everyTopicHoldsItsWatermark();

  // Then the rest, a batch at a time: the same end as one statement had.
  expect(prune(2)).toBe(3);
  expect(watermark("t/a")).toBe(4);
  expect(seqs("t/a")).toEqual([5]);
  expect(watermark("t/b")).toBe(1);
  expect(seqs("t/b")).toEqual([2]);
});

it("events with no seq row never hold the head of a batch", () => {
  for (let i = 1; i <= 3; i++) {
    db.prepare(
      `INSERT INTO events (topic, seq, type, data, server_timestamp) VALUES ('t/orphan', ?, 't', '{}', ?)`,
    ).run(i, OLD - DAY_MS);
  }
  topic("t/a", 2, { 1: OLD });

  // MUTATION: the seq-row condition dropped from the batch — the orphans fill
  // every batch of one, delete nothing, and t/a is never reached.
  expect(batch(1).deleted).toBe(1);
  expect(seqs("t/a")).toEqual([]);
  expect(seqs("t/orphan")).toEqual([1, 2, 3]);
});

it("the size read is the size of what the batch removes", () => {
  topic("t/a", 4, { 1: OLD, 2: OLD + 1, 3: NEW });
  const expected = (
    db
      .prepare(
        `SELECT SUM(LENGTH(CAST(topic AS BLOB)) + LENGTH(CAST(type AS BLOB)) + LENGTH(CAST(data AS BLOB))) AS b
           FROM events WHERE topic = 't/a' AND seq <= 2`,
      )
      .get() as { b: number }
  ).b;

  const { bytes, deleted } = batch(500);

  // MUTATION: a size over other rows than the batch's (the recent one, or the whole log).
  expect(deleted).toBe(2);
  expect(bytes).toBe(expected);
});
