/**
 * storage.clear-attachments' statements, EXECUTED.
 *
 * The request's one commit releases (`unpinned_at`, the row KEPT) what the
 * caller had sent when they asked — and its claims — queues every file for
 * erasure, announces each row and owes the kick that starts the eraser. A
 * change that marked rows (a vanish) owes a job that does the same. Written to
 * tests/vectors/storage-clear-ops.json by
 * serverless/storage-clear-attachments/vectors_test.go, run here against a
 * real SQLite with db/schema.server.sql.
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
const V = Object.fromEntries(
  (
    JSON.parse(readFileSync(join(ROOT, "tests", "vectors", "storage-clear-ops.json"), "utf8")) as {
      name: string;
      ops: Op[];
    }[]
  ).map(v => [v.name, v.ops]),
);

// The request's time in the vectors: 2026-10-23T10:00:00.000Z.
const REQUESTED = Date.UTC(2026, 9, 23, 10);
const DAY = 86_400_000;
const TAP_MINUTE = Math.floor(REQUESTED / 60_000);

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at)
           VALUES ('m1', 'c1', 'user-1', 'x', 't'), ('m0', 'c1', 'user-1', 'x', 't'),
                  ('m2', 'c1', 'user-1', 'x', 't'), ('m9', 'c1', 'someone', 'x', 't');`);
  const att = db.prepare(
    `INSERT INTO message_attachments (attachment_id, message_id, attachment_type, file_id, pinned_at, file_size)
     VALUES (?, ?, 'image', ?, ?, 100)`,
  );
  att.run("a1", "m1", "cid-a1", REQUESTED - DAY); // pinned before the tap
  att.run("a0", "m0", null, null); // never pinned
  att.run("a2", "m2", "cid-a2", REQUESTED + DAY); // sent after the tap
  att.run("a9", "m9", "cid-a9", REQUESTED - DAY); // someone else's
  db.exec(`UPDATE message_attachments SET thumbnail_file_id = 'thumb-a1', thumbnail_size = 10
           WHERE attachment_id = 'a1'`);
  const claim = db.prepare(
    `INSERT INTO file_claims (file_id, user_id, attachment_id, size_bytes, claimed_min, expires_min)
     VALUES (?, ?, ?, 50, ?, 9e9)`,
  );
  claim.run("dm-old", "user-1", "c-old", TAP_MINUTE - 10); // claimed before the tap's minute
  claim.run("dm-now", "user-1", "c-now", TAP_MINUTE); // the tap's own minute
  claim.run("dm-other", "someone", "c-other", TAP_MINUTE - 10); // someone else's
});
afterEach(() => db.close());

function run(ops: Op[]) {
  db.exec("BEGIN");
  for (const op of ops) {
    const st = db.prepare(op.sql);
    const args = (op.args ?? []) as never[];
    if (op.kind === "query") st.all(...args);
    else st.run(...args);
  }
  db.exec("COMMIT");
}
const col = (sql: string, key: string) =>
  db
    .prepare(sql)
    .all()
    .map(r => r[key]);
const released = () =>
  col(
    `SELECT attachment_id FROM message_attachments WHERE unpinned_at IS NOT NULL ORDER BY attachment_id`,
    "attachment_id",
  );
const stillMarked = () =>
  col(
    `SELECT attachment_id FROM message_attachments WHERE clearing_key IS NOT NULL ORDER BY attachment_id`,
    "attachment_id",
  );
const queued = () => col(`SELECT file_id FROM file_erasures ORDER BY file_id`, "file_id");
const claimsReleased = () =>
  col(`SELECT file_id FROM file_claims WHERE released_min IS NOT NULL ORDER BY file_id`, "file_id");
const events = () => db.prepare(`SELECT topic, type, data FROM events ORDER BY seq`).all();
const quota = () =>
  db
    .prepare(
      `SELECT COALESCE(SUM(ma.file_size), 0) AS s FROM message_attachments ma
       JOIN messages m ON m.message_id = ma.message_id
       WHERE m.sender_id = 'user-1' AND ma.unpinned_at IS NULL`,
    )
    .get();

describe("a request frees, in its own commit, what the caller had sent when they asked", () => {
  it("releases the caller's own rows pinned by then — never one sent after, nor anyone else's — and keeps them", () => {
    run(V.request);
    // MUTATION: the release left to a job — the quota and the user wait on the
    // storage network.
    expect(released()).toEqual(["a0", "a1"]);
    // MUTATION: the mark not cleared — a later run reads the rows as owed.
    expect(stillMarked()).toEqual([]);
    expect(col(`SELECT attachment_id FROM message_attachments ORDER BY attachment_id`, "attachment_id")).toEqual([
      "a0",
      "a1",
      "a2",
      "a9",
    ]);
    expect(quota()).toEqual({ s: 100 }); // a2, sent after the tap
  });

  it("queues every file it released for erasure — the file and its thumbnail, and its claims' — in the same commit", () => {
    run(V.request);
    // MUTATION: the thumbnail left out — a released image's preview stays on
    // the network for good. Someone else's files and a2's are never queued.
    expect(queued()).toEqual(["cid-a1", "dm-old", "thumb-a1"]);
    // Privacy deletes, marked as a "Free up space"'s: the card follows them.
    expect(db.prepare(`SELECT DISTINCT privacy, cleared FROM file_erasures`).all()).toEqual([
      { privacy: 1, cleared: 1 },
    ]);
  });

  it("releases its claims made before the tap's minute, never one of that minute nor another account's", () => {
    run(V.request);
    // MUTATION: the minute bound dropped — a file sent in the tap's minute,
    // after the tap, freed; the user filter dropped — another's files freed.
    expect(claimsReleased()).toEqual(["dm-old"]);
  });

  it("announces each released row that had a file, once, and owes the eraser's kick", () => {
    run(V.request);
    const e = events() as { topic: string; type: string; data: string }[];
    expect(e.map(x => [x.topic, x.type])).toEqual([["conversation/c1", "attachment.freed"]]);
    expect(JSON.parse(e[0].data)).toEqual({ attachment_id: "a1", message_id: "m1", conversation_id: "c1" });
    expect(
      db.prepare(`SELECT topic, kind FROM fanout_owed WHERE kind = 'publish'`).all(),
    ).toEqual([{ topic: "storage:erase", kind: "publish" }]);
  });

  it("a second clearing marks, queues and announces nothing it released before", () => {
    run(V.request);
    const again = V.request.map(op =>
      op.sql.includes("clearing_key") || op.sql.includes("idempotency_log") || op.sql.includes("fanout_owed")
        ? { ...op, args: (op.args ?? []).map(a => (typeof a === "string" && a.startsWith("storage.clear-attachments:") ? "later" : a)) }
        : op,
    );
    db.exec(`DELETE FROM file_erasures`);
    run(again);
    // MUTATION: `unpinned_at IS NULL` dropped from the mark — released rows
    // announced and queued again. (The replay keeps the first request's
    // minute, so the claim that request released is named again: still
    // released, queued again harmlessly.)
    expect(queued()).toEqual(["dm-old"]);
    expect(events()).toHaveLength(1);
  });

  it("a claim a delete for everyone released earlier is not marked as this clearing's", () => {
    db.exec(`UPDATE file_claims SET released_min = 7 WHERE file_id = 'dm-old';
             INSERT INTO file_erasures (file_id, privacy, cleared, queued_min) VALUES ('dm-old', 1, 0, 7)`);
    run(V.request);
    // MUTATION: the clearing queueing every released claim — a delete's file
    // counted on the card as the clearing's.
    expect(db.prepare(`SELECT cleared FROM file_erasures WHERE file_id = 'dm-old'`).get()).toEqual({
      cleared: 0,
    });
  });
});

describe("what the card shows is what the button frees", () => {
  // storage.usage's own reads (tests/vectors/storage-usage-ops.json), the
  // card's number: the caller's sent files and its claims.
  const USAGE = Object.fromEntries(
    (
      JSON.parse(readFileSync(join(ROOT, "tests", "vectors", "storage-usage-ops.json"), "utf8")) as {
        name: string;
        ops: Op[];
      }[]
    ).map(v => [v.name, v.ops[0]]),
  );
  const read = (op: Op) =>
    Number((db.prepare(op.sql).get(...((op.args ?? []) as never[])) as { s: number }).s);
  const shown = () => read(USAGE["used"]) + read(USAGE["claimed"]);
  beforeEach(() => {
    // What the card never shows and the button never frees: a group's photo
    // charged to the caller, its profile photo, a reservation in flight.
    db.exec(`INSERT INTO avatar_files (cid, owner, size_bytes, charged_to)
             VALUES ('g1', 'conversation:c1', 300, 'user-1'), ('u1', 'user:user-1', 40, NULL);
             INSERT INTO attachment_reservations (attachment_id, user_id, sealed_bytes, expires_at, created_at)
             VALUES ('r-1', 'user-1', 70, 9e15, 0);`);
  });

  it("the tap takes what was shown down to what it may not take yet, and no further", () => {
    // a1 with its thumbnail, a0, a2 (after the tap), dm-old, dm-now (the tap's minute).
    // MUTATION: the group photo back in the sum — 300 shown that no tap frees.
    // MUTATION: the thumbnail left out of the sum — the card shows less than is freed.
    expect(shown()).toBe(110 + 100 + 100 + 50 + 50);
    run(V["request"]);
    // MUTATION: one side's WHERE hand-written and drifted — the card keeps a row the tap left.
    expect(shown()).toBe(100 + 50);
    expect(db.prepare(`SELECT cid, owner, size_bytes, charged_to FROM avatar_files ORDER BY cid`).all()).toEqual([
      { cid: "g1", owner: "conversation:c1", size_bytes: 300, charged_to: "user-1" },
      { cid: "u1", owner: "user:user-1", size_bytes: 40, charged_to: null },
    ]);
  });

  it("everything held before the tap is freed: the card reads zero", () => {
    db.exec(`UPDATE message_attachments SET pinned_at = ${REQUESTED - DAY} WHERE attachment_id = 'a2';
             UPDATE file_claims SET claimed_min = ${TAP_MINUTE - 10} WHERE file_id = 'dm-now';`);
    run(V["request"]);
    expect(shown()).toBe(0);
  });
});

describe("a change that marked rows (a vanish) releases them through its job", () => {
  it("releases, queues and announces the marked rows, and clears the mark", () => {
    db.exec(`UPDATE message_attachments SET clearing_key = 'k-legacy' WHERE attachment_id IN ('a1', 'a0')`);
    run(V["job release"]);
    expect(released()).toEqual(["a0", "a1"]);
    expect(stillMarked()).toEqual([]);
    expect(queued()).toEqual(["cid-a1", "thumb-a1"]);
    expect((events() as { type: string }[]).map(e => e.type)).toEqual(["attachment.freed"]);
  });

  it("run twice, it releases, queues and announces once", () => {
    db.exec(`UPDATE message_attachments SET clearing_key = 'k-legacy' WHERE attachment_id IN ('a1', 'a0')`);
    run(V["job release"]);
    run(V["job release"]);
    // MUTATION: the release not guarded by the mark — a racing run announces twice.
    expect(events()).toHaveLength(1);
    expect(queued()).toEqual(["cid-a1", "thumb-a1"]);
  });

  it("queues the claims its data names — its owner's, at its minute — and no other", () => {
    db.exec(`UPDATE file_claims SET released_min = 29879165 WHERE file_id IN ('dm-old', 'dm-other');
             UPDATE file_claims SET released_min = 1 WHERE file_id = 'dm-now'`);
    run(V["job queues claims"]);
    // MUTATION: owner or minute dropped — another account's release, or a
    // later one, queued by this change.
    expect(queued()).toEqual(["dm-old"]);
  });
});
