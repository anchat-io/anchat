/**
 * keyring.fetch's read, EXECUTED: the
 * statement serverless/keyring-fetch sends (tests/vectors/keyring-fetch-ops.json,
 * written by its vectors_test.go) against a real SQLite with db/schema.server.sql.
 * The owner-only rule is the function's (Go tests); the SQL's own rule is that it
 * reads ONE account's row and nothing of another's.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
const [READ] = JSON.parse(
  readFileSync(join(ROOT, "tests", "vectors", "keyring-fetch-ops.json"), "utf8"),
) as Array<{ kind: "query"; sql: string }>;

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.prepare(`INSERT INTO profile_keyrings VALUES ('user-1', 2, 5, 1, 'ct-1')`).run();
  db.prepare(`INSERT INTO profile_keyrings VALUES ('user-2', 1, 1, 1, 'ct-2')`).run();
});
afterEach(() => db.close());

it("reads the account's own keyring with its epoch, version, suite and ciphertext", () => {
  expect(db.prepare(READ.sql).all("user-1")).toEqual([
    { epoch: 2, version: 5, suite: 1, ciphertext: "ct-1" },
  ]);
});

it("reads nothing of another account's, and nothing for an account with none", () => {
  // MUTATION: the user_id term dropped — the first row of the table is served to anyone.
  expect(db.prepare(READ.sql).all("user-3")).toEqual([]);
  expect(db.prepare(READ.sql).all("user-2")).toEqual([
    { epoch: 1, version: 1, suite: 1, ciphertext: "ct-2" },
  ]);
});
