/**
 * profile.escrow-fetch's read, EXECUTED (protocol P6): the
 * statement serverless/profile-escrow-fetch sends (tests/vectors/profile-escrow-fetch-ops.json,
 * written by its vectors_test.go) against a real SQLite with db/schema.server.sql. The
 * owner-and-active-device rule is the function's (Go tests); the SQL's own rule is that ONE read
 * gives the escrow row and the profile's position, of ONE account, in exactly one row.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
const [READ] = JSON.parse(
  readFileSync(join(ROOT, "tests", "vectors", "profile-escrow-fetch-ops.json"), "utf8"),
) as Array<{ kind: "query"; sql: string }>;

const SEALED = "A".repeat(2048);
let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.prepare(`INSERT INTO profiles VALUES ('user-1', 3, 9, 'f', 'c')`).run();
  db.prepare(`INSERT INTO profile_escrows VALUES ('user-1', 3, 1, ?)`).run(SEALED);
  db.prepare(`INSERT INTO profiles VALUES ('user-2', 2, 4, 'f', 'c')`).run();
});
afterEach(() => db.close());

const read = (id: string) => db.prepare(READ.sql).all(id, id, id, id, id);

it("reads the escrow, the profile's position and its blob in one row", () => {
  // MUTATION: the blob read apart — the proof races a rotation, and a disagreement is no
  // longer a row no writer makes.
  expect(read("user-1")).toEqual([
    {
      profile_epoch: 3,
      profile_version: 9,
      full_blob: "f",
      card_blob: "c",
      epoch: 3,
      suite: 1,
      sealed: SEALED,
    },
  ]);
});

it("answers one row with no escrow for an account that has none, and zeros for one that never published", () => {
  // MUTATION: an inner join — an account with a profile and no escrow reads as nothing at all,
  // and a recovering device cannot tell "never published" from "published without an escrow".
  expect(read("user-2")).toEqual([
    {
      profile_epoch: 2,
      profile_version: 4,
      full_blob: "f",
      card_blob: "c",
      epoch: null,
      suite: null,
      sealed: null,
    },
  ]);
  expect(read("user-3")).toEqual([
    {
      profile_epoch: 0,
      profile_version: 0,
      full_blob: null,
      card_blob: null,
      epoch: null,
      suite: null,
      sealed: null,
    },
  ]);
});

it("never reads another account's escrow", () => {
  // MUTATION: the user_id term dropped from the join — the first escrow is served to anyone.
  expect(read("user-2")[0]).toMatchObject({ sealed: null });
});

it("a stored escrow is exactly 2048 base64 characters (the table refuses any other)", () => {
  expect(() =>
    db.prepare(`INSERT INTO profile_escrows VALUES ('user-2', 2, 1, 'short')`).run(),
  ).toThrow();
});
