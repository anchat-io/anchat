/**
 * A held name's claim, EXECUTED.
 *
 * username.set's commit (tests/vectors/username-set-ops.json, written by
 * serverless/username-set's vectors_test.go) carries the claim every write that
 * takes a name carries (oramahost/reservednames.go NameClaimOps): the hold
 * judged again in the commit, and the caller's ACCOUNT grant consumed there.
 * Run against a real SQLite with db/schema.server.sql:
 *
 *  - a name nobody holds is taken (no list in the code reserves anything);
 *  - a held name fails the commit, nothing written;
 *  - a live grant to the caller's account lets it through, and is consumed;
 *    the same grant a second time fails;
 *  - a grant to another account, or an expired one, does not count;
 *  - a released name is free again.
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
const RENAME = VECTORS["the rename"];
const CLAIM = RENAME.find(o => o.sql.includes("INSERT INTO held_names"))!;
const NAME = String(CLAIM.args![0]);
const TAG = String(CLAIM.args![2]);
const FUTURE = Date.now() + 3_600_000;

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.prepare(
    `INSERT INTO users (user_id, username_tag, is_active, created_at, updated_at) VALUES ('user-1', 'old', 1, 't', 'u')`,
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
const tagOf = () =>
  (
    db.prepare(`SELECT username_tag FROM users WHERE user_id = 'user-1'`).get() as {
      username_tag: string;
    }
  ).username_tag;
const hold = () =>
  db
    .prepare(
      `INSERT INTO held_names (name, reason, note, created_at) VALUES (?, 'operator', NULL, 1)`,
    )
    .run(NAME);
const grant = (userId: string, expiresAt: number) =>
  db
    .prepare(
      `INSERT INTO reserved_name_grants (name_key, kind, user_id, expires_at, created_at) VALUES (?, 'username', ?, ?, 1)`,
    )
    .run(TAG, userId, expiresAt);
const grants = () => db.prepare(`SELECT COUNT(*) AS n FROM reserved_name_grants`).get();
// The same request again, its record forgotten: what a second claim under the
// same grant meets.
const forgetRecord = () =>
  db.exec(`DELETE FROM idempotency_log; UPDATE users SET username_tag = 'old'`);

test("a name nobody holds is taken: nothing in the code reserves it", () => {
  commit(RENAME);
  expect(tagOf()).toBe(TAG);
  expect(db.prepare(`SELECT COUNT(*) AS n FROM held_names`).get()).toEqual({ n: 0 });
});

test("a held name fails the commit at the claim, nothing written", () => {
  hold();
  // MUTATION: the claim's refusal written as a hold the table accepts.
  expect(() => commit(RENAME)).toThrow(/constraint/i);
  expect(tagOf()).toBe("old");
  expect(db.prepare(`SELECT reason FROM held_names`).all()).toEqual([{ reason: "operator" }]);
});

test("a live grant to the caller's account takes the held name once", () => {
  hold();
  grant("user-1", FUTURE);
  commit(RENAME);
  expect(tagOf()).toBe(TAG);
  // MUTATION: the grant not consumed.
  expect(grants()).toEqual({ n: 0 });
  forgetRecord();
  expect(() => commit(RENAME)).toThrow(/constraint/i);
  expect(tagOf()).toBe("old");
});

test("a grant to another account, or an expired one, does not count", () => {
  hold();
  grant("user-2", FUTURE);
  // MUTATION: the grant read for any account.
  expect(() => commit(RENAME)).toThrow(/constraint/i);
  db.exec(`DELETE FROM reserved_name_grants`);
  grant("user-1", 1);
  expect(() => commit(RENAME)).toThrow(/constraint/i);
  expect(tagOf()).toBe("old");
});

test("a released name is free again", () => {
  hold();
  db.prepare(`DELETE FROM held_names WHERE name = ?`).run(NAME);
  commit(RENAME);
  expect(tagOf()).toBe(TAG);
});

describe("held patterns and standing grants", () => {
  // The vector's name has a `_`; a pattern matches the name with it taken out.
  const PATTERN = NAME.replace(/[_-]/g, "").slice(1);
  const holdPattern = () =>
    db
      .prepare(`INSERT INTO held_patterns (pattern, note, created_at) VALUES (?, NULL, 1)`)
      .run(PATTERN);
  const standing = (userId: string) =>
    db
      .prepare(`INSERT INTO reserved_name_operators (user_id, created_at) VALUES (?, 1)`)
      .run(userId);

  test("a name containing a held pattern, separators taken out, fails the commit", () => {
    expect(NAME).toMatch(/[_-]/);
    holdPattern();
    // MUTATION: the pattern matched on the name as typed — the separator slips it past.
    expect(() => commit(RENAME)).toThrow(/constraint/i);
    expect(tagOf()).toBe("old");
  });

  test("a one-time grant of the exact name overrides a pattern, for its account only", () => {
    holdPattern();
    grant("user-2", FUTURE);
    expect(() => commit(RENAME)).toThrow(/constraint/i);
    db.exec(`DELETE FROM reserved_name_grants`);
    grant("user-1", FUTURE);
    commit(RENAME);
    expect(tagOf()).toBe(TAG);
  });

  test("a standing grant takes a held name and a pattern's, is never consumed, and ends when revoked", () => {
    hold();
    holdPattern();
    standing("user-1");
    commit(RENAME);
    expect(tagOf()).toBe(TAG);
    // MUTATION: the standing grant consumed by its first claim.
    expect(db.prepare(`SELECT COUNT(*) AS n FROM reserved_name_operators`).get()).toEqual({ n: 1 });
    forgetRecord();
    commit(RENAME);
    forgetRecord();
    db.exec(`DELETE FROM reserved_name_operators`);
    expect(() => commit(RENAME)).toThrow(/constraint/i);
  });

  test("a takedown's held slug stays refused under a standing grant; an exact grant frees it", () => {
    db.prepare(
      `INSERT INTO held_names (name, reason, note, created_at) VALUES (?, 'takedown', NULL, 1)`,
    ).run(NAME);
    standing("user-1");
    // MUTATION: --all covering a takedown — a taken-down group's name comes back.
    expect(() => commit(RENAME)).toThrow(/constraint/i);
    grant("user-1", FUTURE);
    commit(RENAME);
    expect(tagOf()).toBe(TAG);
  });

  test("a released pattern frees the name", () => {
    holdPattern();
    db.prepare(`DELETE FROM held_patterns WHERE pattern = ?`).run(PATTERN);
    commit(RENAME);
    expect(tagOf()).toBe(TAG);
  });

  test("a pattern is 3-20 lower-case letters and digits, by the table itself", () => {
    for (const bad of ["ab", "Zzbrand", "zz_brand", "a".repeat(21)]) {
      expect(() =>
        db.prepare(`INSERT INTO held_patterns (pattern, created_at) VALUES (?, 1)`).run(bad),
      ).toThrow(/constraint/i);
    }
  });
});
