/**
 * storage.usage's two reads, EXECUTED: the caller's pinned bytes, and of those
 * the ones a "Free up space" has marked and the storage network has not yet
 * released — counted only while the clearing's job is still owed, so a job that
 * was given up leaves the card waiting on nothing. Written to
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

  it("claims released and not yet reclaimed are used; those an owed clearing names are being released", () => {
    db.exec(`INSERT INTO file_claims (file_id, user_id, attachment_id, size_bytes, claimed_min, expires_min, released_min)
             VALUES ('f1', 'user-1', 'c1', 7, 1, 9, 2),       -- released by a clearing still owed
                    ('f3', 'user-1', 'c3', 3, 1, 9, 4),       -- released by a delete for everyone (or a clearing given up)
                    ('f2', 'user-1', 'c2', 40, 1, 9, NULL),   -- held, counted as claimed
                    ('f9', 'someone', 'c9', 5000, 1, 9, 2);   -- someone else's
             INSERT INTO fanout_owed (change_key, part, topic, kind, event_type, data, ids, armed_at)
             VALUES ('k2', '', 'job', 'job', 'storage.clear-attachments', '{"owner":"user-1","released_min":2}', '', 1)`);
    const both = () =>
      db
        .prepare(V["claims released"].sql)
        .get(...((V["claims released"].args ?? []) as never[])) as {
        released: number;
        releasing: number;
      };
    // MUTATION: the user filter dropped — 5000 of someone else's. MUTATION:
    // the owed-job condition dropped — f3 counts as being released for ever.
    expect(both()).toEqual({ released: 10, releasing: 7 });
    // MUTATION: the released filter dropped from the quota read — a release frees no quota.
    expect(sum(V.claimed)).toBe(40);
    // Unpinned (the job deletes the claim): nothing left of it.
    db.exec(`DELETE FROM file_claims WHERE file_id = 'f1'`);
    expect(both()).toEqual({ released: 3, releasing: 0 });
    // A clearing given up (its owed row deleted): still used, no longer being released.
    db.exec(
      `UPDATE file_claims SET released_min = 2 WHERE file_id = 'f3'; DELETE FROM fanout_owed WHERE change_key = 'k2'`,
    );
    expect(both()).toEqual({ released: 3, releasing: 0 });
  });

  it("a group avatar charged to the caller is used, once per file, until its claim goes", () => {
    db.exec(`INSERT INTO avatar_files (cid, owner, size_bytes, charged_to)
             VALUES ('g1', 'conversation:c1', 300, 'user-1'),
                    ('g1', 'conversation:c2', 300, 'user-1'),   -- the same file in another of its groups
                    ('g2', 'release:conversation:c3', 50, 'user-1'), -- not a group's claim
                    ('g3', 'conversation:c4', 7000, 'someone'),
                    ('u1', 'user:user-1', NULL, NULL);          -- a profile avatar: measured, not counted`);
    // MUTATION: counted per row — 300 twice. MUTATION: the charge filter dropped — someone's 7000.
    expect(sum(V.used)).toBe(100 + 1 + 1000 + 300);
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
