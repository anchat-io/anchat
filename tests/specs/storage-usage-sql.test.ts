/**
 * storage.usage's reads, EXECUTED: the caller's bytes not released (what the
 * quota judges), and the bytes on their way off the network — queued for
 * erasure, or marked by a change whose job is still owed, so a job that was
 * given up leaves the card waiting on nothing. Written to
 * tests/vectors/storage-usage-ops.json by
 * serverless/storage-usage/vectors_test.go, run here against a real SQLite with
 * db/schema.server.sql.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");

interface Op {
  sql: string;
  args?: unknown[];
}
const V = Object.fromEntries(
  (
    JSON.parse(readFileSync(join(ROOT, "tests", "vectors", "storage-usage-ops.json"), "utf8")) as {
      name: string;
      ops: Op[];
    }[]
  ).map(v => [v.name, v.ops[0]]),
);

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at)
           VALUES ('m1', 'c1', 'user-1', 'x', 't'), ('m2', 'c1', 'user-1', 'x', 't'),
                  ('m3', 'c1', 'user-1', 'x', 't'), ('m4', 'c1', 'user-1', 'x', 't'),
                  ('m9', 'c1', 'someone', 'x', 't');`);
  db.exec(`INSERT INTO message_attachments (attachment_id, message_id, attachment_type, file_id, file_size, clearing_key, unpinned_at)
           VALUES ('a1', 'm1', 'image', 'c-a1', 100, 'k1', NULL),   -- marked, still pinned
                  ('a2', 'm2', 'image', 'c-a2', 10,  'k1', 5),      -- marked, released this run
                  ('a3', 'm3', 'image', 'c-a3', 1,   NULL, NULL),   -- not marked
                  ('a4', 'm4', 'image', 'c-a4', 1000,'k-gone', NULL), -- marked by a clearing given up
                  ('a9', 'm9', 'image', 'c-a9', 10000, 'k1', NULL); -- someone else's`);
  db.exec(`INSERT INTO fanout_owed (change_key, part, topic, kind, event_type, data, ids, armed_at)
           VALUES ('k1', '', 'job', 'job', 'storage.clear-attachments', '', '', 1)`);
});
afterEach(() => db.close());

const sum = (op: Op) =>
  (db.prepare(op.sql).get(...((op.args ?? []) as never[])) as { s: number }).s;

describe("storage.usage", () => {
  it("used: the caller's bytes still pinned — marked ones included, released and others' not", () => {
    expect(sum(V.used)).toBe(100 + 1 + 1000);
  });

  it("a row's measured thumbnail is counted with its file, used and releasing alike", () => {
    db.exec(
      `UPDATE message_attachments SET thumbnail_size = 20 WHERE attachment_id IN ('a1', 'a2', 'a3', 'a9')`,
    );
    // MUTATION: the thumbnail left out — a public group's thumbnail pinned and counted nowhere.
    // A released row's (a2) and someone else's (a9) stay out.
    expect(sum(V.used)).toBe(100 + 20 + 1 + 20 + 1000);
    expect(sum(V.releasing)).toBe(100 + 20);
  });

  it("releasing: the caller's marked bytes of a clearing whose job is still owed, still pinned", () => {
    // MUTATION: released rows counted — the card never finishes.
    // MUTATION: the owed-job condition dropped — those 1000 bytes (a given-up clearing)
    // count for ever and the button never comes back.
    // MUTATION: the sender filter dropped — 10000 of someone else's.
    expect(sum(V.releasing)).toBe(100);
  });

  it("claims: only those not released are used; those released and queued are being released", () => {
    db.exec(`INSERT INTO file_claims (file_id, user_id, attachment_id, size_bytes, claimed_min, expires_min, released_min)
             VALUES ('f1', 'user-1', 'c1', 7, 1, 9, 2),       -- released, queued
                    ('f3', 'user-1', 'c3', 3, 1, 9, 4),       -- released, its erase done or lost
                    ('f2', 'user-1', 'c2', 40, 1, 9, NULL),   -- held, counted as claimed
                    ('f9', 'someone', 'c9', 5000, 1, 9, 2);   -- someone else's
             INSERT INTO file_erasures (file_id, privacy, cleared, queued_min) VALUES ('f1', 1, 1, 2), ('f9', 1, 1, 2)`);
    const queued = () =>
      db
        .prepare(V["releasing queued"].sql)
        .get(...((V["releasing queued"].args ?? []) as never[])) as { s: number; since: number };
    // MUTATION: the released filter dropped from the quota read — a release frees no quota.
    expect(sum(V.claimed)).toBe(40);
    // MUTATION: the user filter dropped — 5000 of someone else's.
    expect(queued()).toEqual({ s: 7, since: 2 });
    db.exec(`DELETE FROM file_erasures WHERE file_id = 'f1'`);
    expect(queued()).toEqual({ s: 0, since: null });
  });

  it("a group photo charged to the caller is not used: it is the group's, and no Free up space releases it", () => {
    db.exec(`INSERT INTO avatar_files (cid, owner, size_bytes, charged_to)
             VALUES ('g1', 'conversation:c1', 300, 'user-1'),
                    ('g1', 'conversation:c2', 300, 'user-1'),   -- the same file in another of its groups
                    ('g2', 'release:conversation:c3', 50, 'user-1'), -- not a group's claim
                    ('g3', 'conversation:c4', 7000, 'someone'),
                    ('u1', 'user:user-1', NULL, NULL);          -- a profile avatar: measured, not counted`);
    // MUTATION: the group photos' sum added back — 300 more the button never frees.
    expect(sum(V.used)).toBe(100 + 1 + 1000);
    // Nothing of an avatar is "being released" by a clearing.
    expect(sum(V.releasing)).toBe(100);
    db.exec(`DELETE FROM avatar_files WHERE cid = 'g1'`);
    expect(sum(V.used)).toBe(100 + 1 + 1000);
  });

  it("releasing falls to zero when the job is done (its row deleted) — the answer the card waits for", () => {
    db.exec(`DELETE FROM fanout_owed WHERE change_key = 'k1'`);
    expect(sum(V.releasing)).toBe(0);
  });
});
