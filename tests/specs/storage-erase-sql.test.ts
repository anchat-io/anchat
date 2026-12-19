/**
 * The erase queue's statements, EXECUTED (oramahost/erasures.go).
 *
 * A lane leases a batch due that no live lease holds — one kind, privacy deletes
 * first, its attempts counted — drops before the call every file something not
 * released still holds, records every outcome only under its own lease, and
 * gives a failed file back to wait.
 * storage.usage counts what is still queued as being released. Written to
 * tests/vectors/storage-erase-ops.json by
 * serverless/oramahost/erasures_vectors_test.go, run here against a real
 * SQLite with db/schema.server.sql.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");

interface Op {
  kind: "exec" | "query";
  sql: string;
  args?: unknown[] | null;
}
const V = Object.fromEntries(
  (
    JSON.parse(readFileSync(join(ROOT, "tests", "vectors", "storage-erase-ops.json"), "utf8")) as {
      name: string;
      ops: Op[];
    }[]
  ).map(v => [v.name, v.ops]),
);

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});
afterEach(() => db.close());

const exec = (op: Op, args?: unknown[]) =>
  Number(db.prepare(op.sql).run(...((args ?? op.args ?? []) as never[])).changes);
const get = (op: Op, args?: unknown[]) =>
  db.prepare(op.sql).get(...((args ?? op.args ?? []) as never[])) as Record<string, number | null>;
const queue = (file: string, privacy: number, extra = "") =>
  db.exec(`INSERT INTO file_erasures (file_id, privacy, queued_min) VALUES ('${file}', ${privacy}, 1);${extra}`);
const row = (file: string) =>
  db.prepare(`SELECT * FROM file_erasures WHERE file_id = ?`).get(file) as
    | { lease_token: string | null; attempts: number; next_attempt_at: number; lease_until: number }
    | undefined;
const now = () => Date.now();

const lease = (token: string, ms = 32_000) => exec(V.lease[0], [token, ms]);
const leased = (token: string) =>
  (db.prepare(`SELECT file_id FROM file_erasures WHERE lease_token = ? ORDER BY file_id`).all(token) as {
    file_id: string;
  }[]).map(r => r.file_id);

describe("a lane leases a batch of one kind that no lane holds", () => {
  it("privacy deletes first and alone, the attempt counted when they are taken", () => {
    // Named so that, but for privacy, the routine one comes first.
    queue("a-routine", 0);
    queue("z-private", 1);
    queue("y-private", 1);
    expect(lease("tok-1")).toBe(2);
    // MUTATION: classes mixed in one call (the call carries one immediate flag);
    // privacy deletes behind routine ones.
    expect(leased("tok-1")).toEqual(["y-private", "z-private"]);
    // MUTATION: the attempt counted after the call.
    expect(row("z-private")!.attempts).toBe(1);
    // Routine files are taken once no privacy file is due.
    // MUTATION: routine files starved.
    expect(lease("tok-2")).toBe(1);
    expect(leased("tok-2")).toEqual(["a-routine"]);
  });

  it("at most a batch of 16", () => {
    for (let i = 0; i < 20; i++) queue(`f${String(i).padStart(2, "0")}`, 1);
    // MUTATION: an unbounded batch — past what one host call takes.
    expect(lease("tok-1")).toBe(16);
  });

  it("the lease ends when the argument says, with the lane", () => {
    queue("f1", 1);
    const before = now();
    lease("tok-1", 12_000);
    // MUTATION: a constant lease outliving its lane.
    expect(row("f1")!.lease_until - before).toBeGreaterThanOrEqual(11_000);
    expect(row("f1")!.lease_until - before).toBeLessThan(14_000);
  });

  it("never a file a live lease holds, nor one whose wait is not over", () => {
    queue("held", 1, `UPDATE file_erasures SET lease_token = 'other', lease_until = ${now() + 60_000};`);
    queue("waiting", 1, `UPDATE file_erasures SET next_attempt_at = ${now() + 60_000} WHERE file_id = 'waiting';`);
    // MUTATION: the lease or the wait ignored.
    expect(lease("tok-1")).toBe(0);
  });

  it("a lease that ran out is taken again, behind files not yet tried", () => {
    queue("killed", 1, `UPDATE file_erasures SET lease_token = 'dead', lease_until = 1, attempts = 1;`);
    queue("fresh", 1);
    db.exec(`UPDATE file_erasures SET queued_min = 0 WHERE file_id = 'killed'`);
    lease("tok-1");
    // One batch takes both; the untried one is first in it.
    expect(leased("tok-1")).toEqual(["fresh", "killed"]);
  });

  it("lanes are counted by token, not by file: two lanes at work stop a third", () => {
    for (let i = 0; i < 16; i++) queue(`a${String(i).padStart(2, "0")}`, 1);
    queue("b1", 1);
    queue("c1", 1);
    expect(lease("tok-1")).toBe(16);
    // MUTATION: lanes counted as rows — one batch of 16 fills the cap.
    expect(lease("tok-2")).toBe(2);
    queue("d1", 1);
    // MUTATION: no cap — every kick is a lane.
    expect(lease("tok-3")).toBe(0);
    db.exec(`UPDATE file_erasures SET lease_until = 0 WHERE lease_token = 'tok-2'`);
    expect(lease("tok-3")).toBeGreaterThan(0);
  });
});

describe("a file something not released holds is dropped before the call", () => {
  beforeEach(() => {
    db.exec(`INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at)
             VALUES ('m1', 'c1', 'u', 'x', 't');
             INSERT INTO file_claims (file_id, user_id, attachment_id, size_bytes, claimed_min, expires_min, released_min)
             VALUES ('f1', 'alice', 'c1', 10, 1, 9e9, 5), ('f2', 'alice', 'c2', 10, 1, 9e9, 5);`);
    queue("f1", 1, `UPDATE file_erasures SET lease_token = 'tok-1' WHERE file_id = 'f1';`);
    queue("f2", 1, `UPDATE file_erasures SET lease_token = 'tok-1' WHERE file_id = 'f2';`);
    queue("f3", 1, `UPDATE file_erasures SET lease_token = 'tok-2' WHERE file_id = 'f3';`);
  });
  const drop = () => {
    for (const op of V.kept) exec(op);
  };
  const batch = () => (db.prepare(V.batch[0].sql).all("tok-1") as { file_id: string }[]).map(r => r.file_id);

  it("an attachment row not released, as its file or its thumbnail", () => {
    db.exec(`INSERT INTO message_attachments (attachment_id, message_id, attachment_type, file_id, thumbnail_file_id)
             VALUES ('a1', 'm1', 'image', 'x', 'f1')`);
    drop();
    // MUTATION: thumbnails not counted — a sender's preview erased for everyone.
    expect(batch()).toEqual(["f2"]);
    // Its released claim goes with it; the other file's stays.
    expect(db.prepare(`SELECT file_id FROM file_claims`).all()).toEqual([{ file_id: "f2" }]);
  });

  it("a claim not released holds it, and is never ended", () => {
    db.exec(`UPDATE file_claims SET released_min = NULL WHERE file_id = 'f2'`);
    drop();
    // MUTATION: `released_min IS NULL` dropped.
    expect(batch()).toEqual(["f1"]);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM file_claims WHERE released_min IS NULL`).get()).toEqual({ n: 1 });
  });

  it("released holders do not hold; another lane's rows are left alone", () => {
    db.exec(`INSERT INTO message_attachments (attachment_id, message_id, attachment_type, file_id, unpinned_at)
             VALUES ('a1', 'm1', 'image', 'f1', 1), ('a3', 'm1', 'image', 'f3', NULL)`);
    drop();
    expect(batch()).toEqual(["f1", "f2"]);
    // MUTATION: the token dropped from the drop — another lane's file ended.
    expect(row("f3")).toBeDefined();
  });
});

describe("a batch's outcomes are recorded under its own lease", () => {
  beforeEach(() => {
    for (const f of ["f1", "f2", "f3", "f4"])
      queue(f, 1, `UPDATE file_erasures SET lease_token = 'tok-1', attempts = 1,
                   next_attempt_at = ${now() + 15_000} WHERE file_id = '${f}';`);
    db.exec(`INSERT INTO file_claims (file_id, user_id, attachment_id, size_bytes, claimed_min, expires_min, released_min)
             VALUES ('f1', 'u', 'c1', 10, 1, 9e9, 5);
             INSERT INTO file_claims (file_id, user_id, attachment_id, size_bytes, claimed_min, expires_min)
             VALUES ('f2', 'v', 'c2', 10, 1, 9e9);`);
  });
  const record = () => {
    db.exec("BEGIN");
    for (const op of V.record) exec(op);
    db.exec("COMMIT");
  };

  it("erased end with their released claims; being deleted asked again in 5 s; the rest keep their back-off", () => {
    const before = now();
    record();
    expect(row("f1")).toBeUndefined();
    expect(row("f2")).toBeUndefined();
    // MUTATION: a claim not released ended with its file.
    expect(db.prepare(`SELECT file_id FROM file_claims`).all()).toEqual([{ file_id: "f2" }]);
    const again = row("f3")!;
    // MUTATION: ended on "being deleted"; backed off an hour; left under the lease;
    // the ask counted as a failed attempt (a long delete earns the hour's back-off).
    expect(again.lease_token).toBeNull();
    expect(again.attempts).toBe(0);
    expect(again.next_attempt_at - before).toBeGreaterThanOrEqual(4_000);
    expect(again.next_attempt_at - before).toBeLessThan(7_000);
    const failed = row("f4")!;
    // MUTATION: a failure due at once, or kept under the lease.
    expect(failed.lease_token).toBeNull();
    expect(failed.lease_until).toBe(0);
    expect(failed.next_attempt_at - before).toBeGreaterThanOrEqual(14_000);
  });

  it("after a routine call, a row raised to a privacy delete is ended apart and counted", () => {
    db.exec(`UPDATE file_erasures SET privacy = 0 WHERE file_id != 'f1'`);
    db.exec("BEGIN");
    const changes = V["record routine"].map(op => exec(op));
    db.exec("COMMIT");
    // MUTATION: the raised row ended with the rest, said nowhere.
    expect(changes[1]).toBe(1);
    expect(changes[2]).toBe(1);
    expect(row("f1")).toBeUndefined();
    expect(row("f2")).toBeUndefined();
  });

  it("a lane whose lease ran out changes nothing", () => {
    db.exec(`UPDATE file_erasures SET lease_token = 'tok-2'`);
    record();
    // MUTATION: the token dropped — a late lane ends rows another is erasing.
    expect(db.prepare(`SELECT COUNT(*) AS n FROM file_erasures WHERE lease_token = 'tok-2'`).get()).toEqual({ n: 4 });
    expect(db.prepare(`SELECT COUNT(*) AS n FROM file_claims`).get()).toEqual({ n: 2 });
  });

  it("nothing erased: the batch is only given back", () => {
    for (const op of V["record none erased"]) exec(op);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM file_erasures WHERE lease_token IS NULL`).get()).toEqual({ n: 4 });
  });

  it("a failed call keeps the back-off; calls spent give the batch back untried", () => {
    expect(exec(V.failed[0])).toBe(4);
    expect(row("f1")!.attempts).toBe(1);
    db.exec(`UPDATE file_erasures SET lease_token = 'tok-1'`);
    expect(exec(V["given back"][0])).toBe(4);
    // MUTATION: an untried file counted and backed off.
    expect(row("f1")).toMatchObject({ attempts: 0, next_attempt_at: 0, lease_token: null });
  });
});

describe("the load counts lanes, not files", () => {
  it("one lane of 16 files is one lane", () => {
    for (let i = 0; i < 16; i++)
      queue(`a${i}`, 1, `UPDATE file_erasures SET lease_token = 'tok-1', lease_until = ${now() + 30_000} WHERE file_id = 'a${i}';`);
    queue("due", 1);
    // MUTATION: lanes counted as rows.
    expect(get(V.load[0])).toEqual({ live: 1, due: 1 });
  });
});

describe("a file queued keeps its row; a privacy release makes it private", () => {
  it("routine then privacy: private; privacy then routine: still private", () => {
    exec(V["queue routine"][0]);
    expect(row("f1")).toMatchObject({ attempts: 0 });
    expect(db.prepare(`SELECT privacy FROM file_erasures`).get()).toEqual({ privacy: 0 });
    // MUTATION: the first kind kept — an expiry queued first, a delete for
    // everyone after, and the file is never evicted.
    exec(V["queue privacy"][0]);
    expect(db.prepare(`SELECT privacy FROM file_erasures`).get()).toEqual({ privacy: 1 });
    exec(V["queue routine"][0]);
    expect(db.prepare(`SELECT privacy FROM file_erasures`).get()).toEqual({ privacy: 1 });
  });
});

describe("storage.usage counts what is still queued as being released", () => {
  beforeEach(() => {
    db.exec(`INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at)
             VALUES ('m1', 'c1', 'user-1', 'x', 't'), ('m9', 'c1', 'someone', 'x', 't');
             INSERT INTO message_attachments (attachment_id, message_id, attachment_type, file_id, file_size,
                                              thumbnail_file_id, thumbnail_size, unpinned_at)
             VALUES ('a1', 'm1', 'image', 'f1', 100, 't1', 10, 5), ('a9', 'm9', 'image', 'f9', 1000, NULL, NULL, 5);
             INSERT INTO file_claims (file_id, user_id, attachment_id, size_bytes, claimed_min, expires_min, released_min)
             VALUES ('d1', 'user-1', 'c1', 50, 1, 9e9, 5);`);
  });
  const releasing = () => get(V["releasing queued"][0]);

  it("its released files, thumbnails and claims still queued, and since when", () => {
    expect(releasing()).toEqual({ s: 0, since: null });
    db.exec(`INSERT INTO file_erasures (file_id, privacy, cleared, queued_min)
             VALUES ('f1', 1, 1, 7), ('t1', 1, 1, 8), ('d1', 1, 1, 9), ('f9', 1, 1, 3)`);
    // MUTATION: another sender's file counted; a thumbnail or a claim left out.
    expect(releasing()).toEqual({ s: 160, since: 7 });
    // A delete for everyone's (not cleared): the card says nothing of it.
    // MUTATION: `cleared` dropped from the read — after a delete the card says
    // files are being removed.
    db.exec(`UPDATE file_erasures SET cleared = 0 WHERE file_id = 'd1'`);
    expect(releasing()).toEqual({ s: 110, since: 7 });
    db.exec(`UPDATE file_erasures SET cleared = 1 WHERE file_id = 'd1'`);
    db.exec(`DELETE FROM file_erasures WHERE file_id IN ('f1', 't1')`);
    expect(releasing()).toEqual({ s: 50, since: 9 });
  });
});
