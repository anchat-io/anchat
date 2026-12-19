/**
 * What prune-attachments reads, EXECUTED on a real SQLite with
 * db/schema.server.sql. The Go test holds that the function sends exactly these
 * statements (tests/vectors/prune-attachments-ops.json).
 *
 * Since migration 0212 it handles file claims and nothing else: its
 * tier-retention and lost-owner passes over `message_attachments` exempted every
 * archive conversation, and an archive is the only conversation the server holds.
 * It releases the claims whose retention ran out and queues their files for
 * erasure; any released claim whose erase was lost is queued again.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
const OPS = JSON.parse(
  readFileSync(join(ROOT, "tests", "vectors", "prune-attachments-ops.json"), "utf8"),
) as Array<{ name: string; sql: string; ops?: Array<{ sql: string; args: unknown[] }> }>;
const sqlOf = (name: string) => OPS.find(o => o.name === name)!.sql;

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});
afterEach(() => db.close());

function claim(
  cid: string,
  attachment: string,
  expiresMin: number,
  releasedMin: number | null = null,
) {
  db.prepare(
    `INSERT INTO file_claims (file_id, user_id, attachment_id, size_bytes, claimed_min, expires_min, released_min)
     VALUES (?, 'u', ?, 1, 1, ?, ?)`,
  ).run(cid, attachment, expiresMin, releasedMin);
}

const cids = (rows: unknown[]) => (rows as Array<{ file_id: string }>).map(r => r.file_id);

it("a claim is expired when its retention ran out — never one released, nor one still live", () => {
  claim("cid-expired", "a1", 10);
  claim("cid-released", "a2", 10, 5);
  claim("cid-live", "a3", 1000);
  // MUTATION: the release condition dropped — a released claim queued as a
  // routine delete ahead of its privacy one.
  expect(cids(db.prepare(sqlOf("expired_claims")).all(100))).toEqual(["cid-expired"]);
});

it("the expired claims are released at the run's minute, and only they", () => {
  claim("cid-expired", "a1", 10);
  claim("cid-released", "a2", 10, 5);
  claim("cid-live", "a3", 1000);
  db.prepare(sqlOf("release_expired")).run(100, 100);
  expect(
    db.prepare(`SELECT file_id, released_min FROM file_claims ORDER BY file_id`).all(),
  ).toEqual([
    { file_id: "cid-expired", released_min: 100 },
    // MUTATION: `released_min IS NULL` dropped — a release's first minute moved.
    { file_id: "cid-live", released_min: null },
    { file_id: "cid-released", released_min: 5 },
  ]);
});

it("every released claim is one whose file is still to be erased", () => {
  claim("x", "att-x", 1000, 5);
  claim("y", "att-y", 1000);
  expect(cids(db.prepare(sqlOf("released_claims")).all())).toEqual(["x"]);
});

it("the run's one commit: an expired file stays a routine delete, a lost release is queued as a privacy one", () => {
  claim("cid-expired", "a1", 10);
  claim("cid-lost", "a2", 1000, 5); // released, its erase lost
  claim("cid-live", "a3", 1000);
  db.exec(`INSERT INTO file_erasures (file_id, privacy, queued_min) VALUES ('cid-queued', 0, 1)`);
  claim("cid-queued", "a4", 1000, 5); // released by an expiry earlier, still waiting
  db.exec("BEGIN");
  for (const op of OPS.find(o => o.name === "pass at minute 100")!.ops!)
    db.prepare(op.sql).run(...(op.args as never[]));
  db.exec("COMMIT");
  // MUTATION: the re-queue an upsert — every expiry evicted cluster-wide at once.
  expect(db.prepare(`SELECT file_id, privacy FROM file_erasures ORDER BY file_id`).all()).toEqual([
    { file_id: "cid-expired", privacy: 0 },
    { file_id: "cid-lost", privacy: 1 },
    { file_id: "cid-queued", privacy: 0 },
  ]);
});
