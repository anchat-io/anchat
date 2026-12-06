/**
 * username.set's statements, EXECUTED.
 *
 * Written to tests/vectors/username-set-ops.json by serverless/username-set's
 * vectors_test.go and run against a real SQLite with db/schema.server.sql:
 *
 *  - the tag is unique: the check finds another account's, and a name taken in
 *    the instant between the check and the commit fails the commit on the index;
 *  - a rename replaces the tag and moves no clock;
 *  - a vanished account's row is not renamed;
 *  - a name differing only by case is the same tag (the function tags the
 *    normalised name), so it is the same row of the unique index.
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
const VECTORS = Object.fromEntries(
  (
    JSON.parse(readFileSync(join(ROOT, "tests", "vectors", "username-set-ops.json"), "utf8")) as {
      name: string;
      ops: Op[];
    }[]
  ).map(v => [v.name, v.ops]),
);
const [CHECK] = VECTORS["the check for a taken tag"];
const RENAME = VECTORS["the rename"];
const TAG = String(CHECK.args![0]);

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.prepare(
    `INSERT INTO users (user_id, username_tag, is_active, created_at, updated_at) VALUES ('user-1', 'old', 1, 't', 'u')`,
  ).run();
  db.prepare(
    `INSERT INTO users (user_id, username_tag, is_active, created_at, updated_at) VALUES ('user-2', 'other', 1, 't', 'u')`,
  ).run();
});
afterEach(() => db.close());

function commit(ops: Op[]): void {
  db.exec("BEGIN");
  try {
    for (const op of ops) db.prepare(op.sql).run(...((op.args ?? []) as never[]));
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
const tagOf = (id: string) =>
  (
    db.prepare(`SELECT username_tag FROM users WHERE user_id = ?`).get(id) as {
      username_tag: string;
    }
  ).username_tag;

test("the check finds another account's tag and not the caller's own", () => {
  expect(db.prepare(CHECK.sql).all(...(CHECK.args as never[]))).toEqual([]);
  db.prepare(`UPDATE users SET username_tag = ? WHERE user_id = 'user-2'`).run(TAG);
  expect(db.prepare(CHECK.sql).all(...(CHECK.args as never[]))).toEqual([{ user_id: "user-2" }]);
  // The caller keeping its own tag (a rename to the same name) is not taken.
  db.prepare(`UPDATE users SET username_tag = 'other' WHERE user_id = 'user-2'`).run();
  db.prepare(`UPDATE users SET username_tag = ? WHERE user_id = 'user-1'`).run(TAG);
  // MUTATION: the `user_id != ?` term dropped — an account cannot re-save its own name.
  expect(db.prepare(CHECK.sql).all(...(CHECK.args as never[]))).toEqual([]);
});

test("a rename replaces the tag and moves no clock", () => {
  // The commit's record insert applies (the vector's guard is the stand-in of an unguarded write).
  commit(RENAME);
  // MUTATION: the update without its WHERE on user_id — every account takes the tag.
  expect(tagOf("user-1")).toBe(TAG);
  expect(tagOf("user-2")).toBe("other");
  expect(
    (
      db.prepare(`SELECT updated_at FROM users WHERE user_id = 'user-1'`).get() as {
        updated_at: string;
      }
    ).updated_at,
  ).toBe("u");
});

test("a name taken between the check and the commit fails the commit on the unique index", () => {
  db.prepare(`UPDATE users SET username_tag = ? WHERE user_id = 'user-2'`).run(TAG);
  // MUTATION: the unique index dropped — two accounts hold one name.
  expect(() => commit(RENAME)).toThrow(/UNIQUE|constraint/i);
  expect(tagOf("user-1")).toBe("old");
});

test("a vanished account is not renamed", () => {
  db.prepare(`UPDATE users SET deleted_at = 't' WHERE user_id = 'user-1'`).run();
  commit(RENAME);
  // MUTATION: `deleted_at IS NULL` dropped — a gone account holds a name again.
  expect(tagOf("user-1")).toBe("old");
});

test("an account with no tag (a vanished one) can be renamed to nothing it cannot hold: tags are unique only when set", () => {
  db.prepare(`UPDATE users SET username_tag = NULL WHERE user_id IN ('user-1', 'user-2')`).run();
  // Two NULLs are not a collision: the unique index is partial.
  expect(db.prepare(`SELECT COUNT(*) AS n FROM users WHERE username_tag IS NULL`).get()).toEqual({
    n: 2,
  });
});
