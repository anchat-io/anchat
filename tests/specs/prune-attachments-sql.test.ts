/**
 * What prune-attachments reads, EXECUTED on a real SQLite with
 * db/schema.server.sql. The Go test holds that the function sends exactly these
 * statements (tests/vectors/prune-attachments-ops.json).
 *
 * Since migration 0212 it reclaims file claims and nothing else: its
 * tier-retention and lost-owner passes over `message_attachments` exempted every
 * archive conversation, and an archive is the only conversation the server holds.
 * A claim is due when its uploader released it or its retention ran out; the
 * pages are keyed on the content id.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
const OPS = JSON.parse(
  readFileSync(join(ROOT, "tests", "vectors", "prune-attachments-ops.json"), "utf8"),
) as Array<{ name: string; sql: string }>;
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

it("a claim is due when released, or past its expiry — and not before", () => {
  claim("cid-expired", "a1", 10);
  claim("cid-released", "a2", 1000, 5);
  claim("cid-live", "a3", 1000);
  // MUTATION: the release condition dropped — a sender's delete for everyone
  // waits out its retention; or the expiry dropped — nothing ever ends.
  expect(cids(db.prepare(sqlOf("due_claims")).all(100, "", 25))).toEqual([
    "cid-expired",
    "cid-released",
  ]);
});

it("the claims are paged by content id", () => {
  for (const c of ["c", "a", "b"]) claim(c, `att-${c}`, 1);
  expect(cids(db.prepare(sqlOf("due_claims")).all(100, "", 2))).toEqual(["a", "b"]);
  // MUTATION: the keyset dropped — the first page again, for good.
  expect(cids(db.prepare(sqlOf("due_claims")).all(100, "b", 2))).toEqual(["c"]);
});

it("a reclaimed claim ends, and only that one", () => {
  claim("x", "att-x", 1);
  claim("y", "att-y", 1);
  db.prepare(sqlOf("delete_claim")).run("x", "att-x");
  expect(cids(db.prepare(`SELECT file_id FROM file_claims`).all())).toEqual(["y"]);
});
