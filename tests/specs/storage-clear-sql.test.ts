/**
 * storage.clear-attachments' statements, EXECUTED.
 *
 * The request's one commit marks what it frees; the job it owes unpins and
 * records released (`unpinned_at`, the row KEPT) what was marked, and
 * only that. Written to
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

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at)
           VALUES ('m1', 'c1', 'user-1', 'x', 't'), ('m0', 'c1', 'user-1', 'x', 't'),
                  ('m2', 'c1', 'user-1', 'x', 't'), ('m9', 'c1', 'someone', 'x', 't');`);
  const att = db.prepare(
    `INSERT INTO message_attachments (attachment_id, message_id, attachment_type, file_id, pinned_at)
     VALUES (?, ?, 'image', ?, ?)`,
  );
  att.run("a1", "m1", "cid-a1", REQUESTED - DAY); // pinned before the tap
  att.run("a0", "m0", null, null); // never pinned
  att.run("a2", "m2", "cid-a2", REQUESTED + DAY); // sent after the tap
  att.run("a9", "m9", "cid-a9", REQUESTED - DAY); // someone else's
});
afterEach(() => db.close());

function run(ops: Op[]) {
  db.exec("BEGIN");
  const affected: number[] = [];
  for (const op of ops) {
    const st = db.prepare(op.sql);
    const args = (op.args ?? []) as never[];
    if (op.kind === "query") st.all(...args);
    else affected.push(Number(st.run(...args).changes));
  }
  db.exec("COMMIT");
  return affected;
}
const marked = () =>
  db
    .prepare(
      `SELECT attachment_id FROM message_attachments WHERE clearing_key IS NOT NULL ORDER BY attachment_id`,
    )
    .all()
    .map(r => r.attachment_id);
const left = () =>
  db
    .prepare(`SELECT attachment_id FROM message_attachments ORDER BY attachment_id`)
    .all()
    .map(r => r.attachment_id);
const released = () =>
  db
    .prepare(
      `SELECT attachment_id FROM message_attachments WHERE unpinned_at IS NOT NULL ORDER BY attachment_id`,
    )
    .all()
    .map(r => r.attachment_id);
const stillMarked = () =>
  db
    .prepare(
      `SELECT attachment_id FROM message_attachments WHERE clearing_key IS NOT NULL ORDER BY attachment_id`,
    )
    .all()
    .map(r => r.attachment_id);

describe("a request frees what the caller had sent when they asked", () => {
  it("marks the caller's own attachments pinned by then — never one sent after, nor anyone else's — and owes the job", () => {
    run(V.mark);
    expect(marked()).toEqual(["a0", "a1"]);
    expect(db.prepare(`SELECT kind, event_type FROM fanout_owed`).all()).toEqual([
      { kind: "job", event_type: "storage.clear-attachments" },
    ]);
  });

  it("the job keeps the rows it releases — marked released, mark cleared — and announces only what was on the network", () => {
    run(V.mark);
    run(V["record a1 unpinned"]);
    run(V["release a1 and a0"]);
    // MUTATION: the DELETE back — the row of a released file is gone, and a
    // device offline past the 7-day events learns of nothing.
    expect(left()).toEqual(["a0", "a1", "a2", "a9"]);
    // a1 was unpinned, a0 never had a file: both stop counting as stored space.
    expect(released()).toEqual(["a0", "a1"]);
    // MUTATION: the mark not cleared — the next run, or a later clearing,
    // reads the row as owed again and announces it twice.
    expect(stillMarked()).toEqual([]);
    expect(db.prepare(`SELECT topic, seq, type FROM events`).all()).toEqual([
      { topic: "conversation/c1", seq: 1, type: "attachment.freed" },
    ]);
  });

  it("a row still pinned — its unpin failed — is neither released nor announced, and waits for the job's next run", () => {
    run(V.mark);
    run(V["release a1 and a0"]);
    // a0 never had a file, so it is released; a1 stays pinned and marked.
    expect(released()).toEqual(["a0"]);
    expect(stillMarked()).toEqual(["a1"]);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM events`).get()).toEqual({ n: 0 });
    expect(db.prepare(`SELECT COUNT(*) AS n FROM event_seq`).get()).toEqual({ n: 0 });
  });

  it("the storage quota no longer counts a released row, and the next clearing does not mark it again", () => {
    const quota = () =>
      db
        .prepare(
          `SELECT COALESCE(SUM(ma.file_size), 0) AS s FROM message_attachments ma
           JOIN messages m ON m.message_id = ma.message_id
           WHERE m.sender_id = 'user-1' AND ma.unpinned_at IS NULL`,
        )
        .get();
    db.exec(`UPDATE message_attachments SET file_size = 100`);
    expect(quota()).toEqual({ s: 300 });
    run(V.mark);
    run(V["record a1 unpinned"]);
    run(V["release a1 and a0"]);
    expect(quota()).toEqual({ s: 100 }); // a2, sent after the tap
    // A second tap: a1 and a0 are released and kept, so the mark skips them
    // (MUTATION: the `unpinned_at IS NULL` dropped from the mark — they are
    // marked, and announced, again).
    const mark = V.mark.find(o => o.sql.includes("SET clearing_key = ?"))!;
    run([{ ...mark, args: ["a-later-clearing", ...(mark.args ?? []).slice(1)] }]);
    expect(stillMarked()).toEqual([]);
  });

  it("a file another account's row also uses is never deleted by this clearing; no avatar is read", () => {
    run(V.mark);
    const pinned = () =>
      db
        .prepare(V["read what is pinned"][0].sql)
        .all(...((V["read what is pinned"][0].args ?? []) as never[]))
        .map(r => [r.attachment_id, r.shared]);
    expect(pinned()).toEqual([["a1", 0]]);

    // MUTATION: the reference check dropped — any account registers a
    // message of its own naming another's cid, clears it, and the other's
    // file is evicted cluster-wide.
    db.exec(`UPDATE message_attachments SET file_id = 'cid-a1' WHERE attachment_id = 'a9'`);
    expect(pinned()).toEqual([["a1", 1]]);
    db.exec(`UPDATE message_attachments SET file_id = 'cid-a9' WHERE attachment_id = 'a9'`);
    // No avatar holds it (migration 0309): an avatar is a content id, an attachment a stored file
    // id, and the read names no avatar table. MUTATION: avatarInUseSQL kept in the attachments'
    // read — a check against rows that can never name a stored file.
    db.exec(`INSERT INTO avatar_files (cid, owner) VALUES ('cid-a1', 'user:u-x')`);
    expect(pinned()).toEqual([["a1", 0]]);
    expect(V["read what is pinned"][0].sql).not.toMatch(/avatar_files/);
  });

  it("a file another row holds as its thumbnail is in use; a row's own thumbnail is checked the same way", () => {
    run(V.mark);
    const pinned = () =>
      db
        .prepare(V["read what is pinned"][0].sql)
        .all(...((V["read what is pinned"][0].args ?? []) as never[]))
        .map(r => [r.attachment_id, r.shared, r.thumbnail_file_id, r.thumb_shared]);

    // MUTATION: thumbnails not counted — a recipient names the sender's
    // thumbnail as their attachment's file, clears it, and the sender's
    // thumbnail is gone for everyone.
    db.exec(
      `UPDATE message_attachments SET thumbnail_file_id = 'cid-a1' WHERE attachment_id = 'a9'`,
    );
    expect(pinned()).toEqual([["a1", 1, null, 0]]);

    db.exec(`UPDATE message_attachments SET thumbnail_file_id = NULL WHERE attachment_id = 'a9';
             UPDATE message_attachments SET thumbnail_file_id = 'thumb-1' WHERE attachment_id = 'a1'`);
    expect(pinned()).toEqual([["a1", 0, "thumb-1", 0]]);
    db.exec(`UPDATE message_attachments SET file_id = 'thumb-1' WHERE attachment_id = 'a9'`);
    expect(pinned()).toEqual([["a1", 0, "thumb-1", 1]]);
  });

  it("a file another account claims (a DM's, a private group's) is never unpinned by this clearing", () => {
    run(V.mark);
    const pinned = () =>
      db
        .prepare(V["read what is pinned"][0].sql)
        .all(...((V["read what is pinned"][0].args ?? []) as never[]))
        .map(r => [r.attachment_id, r.shared, r.thumb_shared]);
    db.exec(
      `UPDATE message_attachments SET thumbnail_file_id = 'thumb-1' WHERE attachment_id = 'a1'`,
    );
    expect(pinned()).toEqual([["a1", 0, 0]]);
    // MUTATION: the file claims left out of cidInUseSQL — a member who received
    // Alice's file in a DM names its cid in a public group's message, clears
    // it, and Alice's file is unpinned under her standing claim.
    db.exec(`INSERT INTO file_claims (file_id, user_id, attachment_id, size_bytes, claimed_min, expires_min)
             VALUES ('cid-a1', 'alice', 'c-alice', 100, 1, 9e9)`);
    expect(pinned()).toEqual([["a1", 1, 0]]);
    // A thumbnail is claimed as an object of its own, and held the same way.
    db.exec(`UPDATE file_claims SET file_id = 'thumb-1'`);
    expect(pinned()).toEqual([["a1", 0, 1]]);
    // MUTATION: `released_min IS NULL` dropped — a claim being let go keeps
    // the other's file pinned for good.
    db.exec(`UPDATE file_claims SET released_min = 5`);
    expect(pinned()).toEqual([["a1", 0, 0]]);
  });

  it("a claim's own file is free of it, never of another claim not released", () => {
    const [read] = V["is c1's file held elsewhere"];
    const cid = read.args![0] as string;
    const held = () =>
      (db.prepare(read.sql).get(...((read.args ?? []) as never[])) as { n: number }).n;
    db.exec(`INSERT INTO file_claims (file_id, user_id, attachment_id, size_bytes, claimed_min, expires_min)
             VALUES ('${cid}', 'user-1', 'c1', 100, 1, 2)`);
    // MUTATION: the claim's own exception dropped — an expired claim's own
    // row holds its file, and the prune never unpins it.
    expect(held()).toBe(0);
    // Another claim of the same object cannot exist (cid is the claims' key);
    // what else holds it is a claim of another attachment once its own ends.
    db.exec(
      `UPDATE file_claims SET attachment_id = 'c-other', user_id = 'someone', expires_min = 9e9`,
    );
    expect(held()).toBe(1);
  });

  it("a thumbnail's unpin is recorded on its own, the row stays pinned, and the next read shows it recorded (nothing done is done twice)", () => {
    db.exec(
      `UPDATE message_attachments SET thumbnail_file_id = 'thumb-1' WHERE attachment_id = 'a1'`,
    );
    run(V.mark);
    const row = () =>
      db
        .prepare(
          `SELECT unpinned_at, thumbnail_unpinned_at FROM message_attachments WHERE attachment_id = 'a1'`,
        )
        .get() as { unpinned_at: number | null; thumbnail_unpinned_at: number | null };
    const page = () =>
      db
        .prepare(V["read what is pinned"][0].sql)
        .all(...((V["read what is pinned"][0].args ?? []) as never[]))
        .map(r => [r.attachment_id, r.thumbnail_unpinned_at !== null]);
    expect(page()).toEqual([["a1", false]]);

    run(V["record a1 thumbnail unpinned"]);
    // MUTATION: the thumbnail recorded only with the file — a run that dies
    // between the two calls unpins the thumbnail again on every run.
    expect(row().thumbnail_unpinned_at).not.toBeNull();
    // The row is released only when its file is too: it still counts as
    // stored space, and is still on the job's page.
    expect(row().unpinned_at).toBeNull();
    expect(page()).toEqual([["a1", true]]);

    // Recorded once: a second record keeps the first time.
    const first = row().thumbnail_unpinned_at;
    db.exec(`UPDATE message_attachments SET thumbnail_unpinned_at = 1 WHERE attachment_id = 'a1'`);
    run(V["record a1 thumbnail unpinned"]);
    expect(row().thumbnail_unpinned_at).toBe(1);
    expect(first).not.toBe(1);

    run(V["record a1 unpinned"]);
    run(V["release a1 and a0"]);
    expect(released()).toEqual(["a0", "a1"]);
  });

  describe("the caller's file claims (a DM's, a private group's files)", () => {
    const MINUTE = 60_000;
    const REQUESTED_MIN = REQUESTED / MINUTE;
    beforeEach(() => {
      const claim = db.prepare(
        `INSERT INTO file_claims (file_id, user_id, attachment_id, size_bytes, claimed_min, expires_min, released_min)
         VALUES (?, ?, ?, 100, ?, ?, ?)`,
      );
      claim.run("f-old", "user-1", "c-old", REQUESTED_MIN - 1440, REQUESTED_MIN + 9e5, null); // claimed the day before
      claim.run("f-tap", "user-1", "c-tap", REQUESTED_MIN, REQUESTED_MIN + 9e5, null); // the tap's own minute
      claim.run("f-after", "user-1", "c-after", REQUESTED_MIN + 1, REQUESTED_MIN + 9e5, null); // after the tap
      claim.run("f-done", "user-1", "c-done", REQUESTED_MIN - 1440, REQUESTED_MIN + 9e5, 5); // released already
      claim.run("f-other", "someone", "c-other", REQUESTED_MIN - 1440, REQUESTED_MIN + 9e5, null); // another account's
    });
    const claims = () =>
      Object.fromEntries(
        db
          .prepare(`SELECT attachment_id, released_min FROM file_claims ORDER BY attachment_id`)
          .all()
          .map(r => [r.attachment_id, r.released_min]),
      );
    const releaseOp = () => V.mark.find(o => o.sql.includes("UPDATE file_claims"))!;

    it("the request's commit releases the caller's claims made before the tap — never one after, nor another account's", () => {
      run(V.mark);
      const minute = releaseOp().args![0];
      // MUTATION: the user filter dropped — c-other released. MUTATION: the
      // request's time dropped — c-after (sent after the tap) released.
      // MUTATION: `released_min IS NULL` dropped — c-done's first minute moves.
      expect(claims()).toEqual({
        "c-after": null,
        "c-done": 5,
        "c-old": minute,
        "c-other": null,
        // A claim knows its minute only: one of the tap's own minute errs on staying.
        "c-tap": null,
      });
      // In the same commit as the mark, not apart from it.
      expect(marked()).toEqual(["a0", "a1"]);
    });

    it("a second release changes nothing", () => {
      run(V.mark);
      const before = claims();
      const op = releaseOp();
      expect(run([{ ...op, args: [(op.args![0] as number) + 60, ...op.args!.slice(1)] }])).toEqual([
        0,
      ]);
      expect(claims()).toEqual(before);
    });

    it("the job reads exactly the claims its request released — named by owner and minute in its data — and deletes each once unpinned", () => {
      run(V.mark);
      const job = db.prepare(`SELECT data FROM fanout_owed WHERE kind = 'job'`).get() as {
        data: string;
      };
      // MUTATION: the job's data dropped — it reads nothing and the claims wait for the prune.
      expect(JSON.parse(job.data)).toEqual({ owner: "user-1", released_min: releaseOp().args![0] });
      const read = V["read the claims released"][0];
      const page = () =>
        db
          .prepare(read.sql)
          .all(...((read.args ?? []) as never[]))
          .map(r => r.attachment_id);
      // MUTATION: the minute dropped — c-done (released by an earlier delete) is
      // read too; the owner dropped — c-other.
      expect(page()).toEqual(["c-old"]);

      db.exec(`INSERT INTO file_claims (file_id, user_id, attachment_id, size_bytes, claimed_min, expires_min, released_min)
               VALUES ('0123456789abcdef0123456789abcdef', 'user-1', 'c1', 1, 1, 9, 2)`);
      run(V["delete claim c1"]);
      expect(Object.keys(claims())).not.toContain("c1");
      // A claim not released is never deleted by it.
      db.exec(`UPDATE file_claims SET released_min = NULL WHERE attachment_id = 'c-old';
               UPDATE file_claims SET file_id = '0123456789abcdef0123456789abcdef' WHERE attachment_id = 'c-old'`);
      expect(
        run([
          {
            ...V["delete claim c1"][0],
            args: ["0123456789abcdef0123456789abcdef", "c-old"],
          },
        ]),
      ).toEqual([0]);
    });
  });

  it("run twice, the job releases and announces once", () => {
    run(V.mark);
    run(V["record a1 unpinned"]);
    run(V["release a1 and a0"]);
    run(V["release a1 and a0"]);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM events`).get()).toEqual({ n: 1 });
    expect(
      db.prepare(`SELECT next_seq FROM event_seq WHERE topic = 'conversation/c1'`).get(),
    ).toEqual({
      next_seq: 1,
    });
  });
});
