/**
 * Which profile signers get `signer_evidence`, EXECUTED: the
 * read oramahost's ProfileSignerEvidence sends (tests/vectors/profile-signer-evidence-ops.json,
 * written by its profilesigner_test.go) against a real SQLite with db/schema.server.sql.
 *
 * A signer that is not ACTIVE gets its kept keys: one the account revoked (its credential is
 * gone), and one still listed whose credential has lapsed — `prekeys.fetch` serves a lapsed
 * credential to nobody, so without this read the reader has no key for it, the account's profile
 * is `profile-signer-unknown`, and no sibling can sign the removal that would prune it. A signer
 * with a live credential gets nothing: the reader takes its credential.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
const [READ] = JSON.parse(
  readFileSync(join(ROOT, "tests", "vectors", "profile-signer-evidence-ops.json"), "utf8"),
) as Array<{ kind: "query"; sql: string }>;

const PAST = "2020-01-01T00:00:00.000Z";
const FUTURE = "2999-01-01T00:00:00.000Z";

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});
afterEach(() => db.close());

const keep = (userId: string, deviceId: string) =>
  db
    .prepare(`INSERT INTO profile_signer_keys VALUES (?, ?, 1, 'ED', 'X', 'M')`)
    .run(userId, deviceId);
const credential = (userId: string, deviceId: string, expiresAt: string) =>
  db
    .prepare(
      `INSERT INTO device_credentials (user_id, device_id, ed25519_pub, x25519_pub, mlkem_pub,
         account_sig, created_at, expires_at) VALUES (?, ?, 'ED', 'X', 'M', 'S', ?, ?)`,
    )
    .run(userId, deviceId, PAST, expiresAt);
const served = (...ids: string[]) =>
  (db.prepare(READ.sql).all(JSON.stringify(ids)) as Array<{ user_id: string }>)
    .map(r => r.user_id)
    .sort();

it("a listed signer whose credential lapsed is served its keys", () => {
  keep("lapsed", "drawer-phone");
  credential("lapsed", "drawer-phone", PAST);
  // MUTATION: the lapsed half dropped (only revoked signers) — the profile of an account whose
  // last publisher lapsed is unreadable, and its siblings cannot prune it.
  expect(served("lapsed")).toEqual(["lapsed"]);
});

it("a revoked signer is served its keys; one whose credential is gone too", () => {
  keep("revoked", "old-phone");
  db.prepare(`INSERT INTO revoked_devices VALUES ('revoked', 'old-phone', ?)`).run(PAST);
  keep("purged", "gone-phone");
  expect(served("revoked", "purged")).toEqual(["purged", "revoked"]);
});

it("an active signer is served nothing; only the accounts asked are read", () => {
  keep("active", "phone");
  credential("active", "phone", FUTURE);
  keep("other", "lapsed-phone");
  credential("other", "lapsed-phone", PAST);
  // MUTATION: evidence for every signer — harmless to the reader, but the rule is "not active".
  expect(served("active")).toEqual([]);
  expect(served("active", "other")).toEqual(["other"]);
});
