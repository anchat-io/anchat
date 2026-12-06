/**
 * profile.fetch's read, EXECUTED: the
 * ciphertexts of the bound ids and their position, nothing else, and nothing of an
 * id that was not bound. Written to tests/vectors/profile-fetch-ops.json by the
 * function's vectors_test.go. Who may be bound is the relation (key-access-sql).
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
const [READ] = JSON.parse(
  readFileSync(join(ROOT, "tests", "vectors", "profile-fetch-ops.json"), "utf8"),
) as Array<{ sql: string; args: unknown[] }>;

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  const ins = db.prepare(
    `INSERT INTO profiles (user_id, epoch, version, full_blob, card_blob) VALUES (?, ?, ?, ?, ?)`,
  );
  ins.run("a", 2, 5, "FULL-A", "CARD-A");
  ins.run("b", 1, 3, "FULL-B", "CARD-B");
  ins.run("stranger", 1, 1, "FULL-S", "CARD-S");
});
afterEach(() => db.close());

it("returns the bound ids' two ciphertexts, their epoch and version, and no other column", () => {
  const rows = db.prepare(READ.sql).all(...(READ.args as never[])) as Array<
    Record<string, unknown>
  >;
  // MUTATION: a clock or author column selected — the read becomes an activity signal.
  expect(Object.keys(rows[0]).sort()).toEqual([
    "card_blob",
    "epoch",
    "full_blob",
    "user_id",
    "version",
  ]);
  expect(rows.map(r => r.user_id).sort()).toEqual(["a", "b"]);
});

it("returns nothing of an id that was not bound", () => {
  const rows = db.prepare(READ.sql).all(JSON.stringify(["stranger"])) as Array<
    Record<string, unknown>
  >;
  expect(rows).toEqual([
    { user_id: "stranger", epoch: 1, version: 1, full_blob: "FULL-S", card_blob: "CARD-S" },
  ]);
  // The vector binds a and b: stranger is not among them.
  const bound = db.prepare(READ.sql).all(...(READ.args as never[])) as Array<{ user_id: string }>;
  expect(bound.map(r => r.user_id)).not.toContain("stranger");
});

it("a bound id that has no profile has no row: 'not published' is the function's word, not a null", () => {
  expect(db.prepare(READ.sql).all(JSON.stringify(["nobody"]))).toEqual([]);
});

// A requester shows itself to the people it asks. profile.fetch
// is the relation (KeyAccessAmong) and then this read; here both run, per path.
describe("who profile.fetch serves while a request is pending", () => {
  const [AMONG] = JSON.parse(
    readFileSync(join(ROOT, "tests", "vectors", "key-access-among-ops.json"), "utf8"),
  ) as Array<{ sql: string }>;

  function member(
    conv: string,
    type: "GROUP",
    createdBy: string,
    user: string,
    status: string,
    role = "MEMBER",
    requestedBy: string | null = null,
    left: string | null = null,
  ) {
    db.prepare(
      `INSERT OR IGNORE INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
       VALUES (?, ?, ?, 't', 't')`,
    ).run(conv, type, createdBy);
    db.prepare(
      `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, requested_by, left_at)
       VALUES (?, ?, ?, ?, ?, 't', ?, ?)`,
    ).run(`${conv}:${user}`, conv, user, role, status, requestedBy, left);
  }
  const profile = (user: string) =>
    db
      .prepare(
        `INSERT OR REPLACE INTO profiles (user_id, epoch, version, full_blob, card_blob) VALUES (?, 1, 1, ?, ?)`,
      )
      .run(user, `FULL-${user}`, `CARD-${user}`);
  /** What profile.fetch hands `caller` for `ids`: the relation, then the read over the related. */
  function served(caller: string, ...ids: string[]): string[] {
    const related = (
      db.prepare(AMONG.sql).all(JSON.stringify(ids), caller, caller) as Array<{ user_id: string }>
    ).map(r => r.user_id);
    return (db.prepare(READ.sql).all(JSON.stringify(related)) as Array<{ user_id: string }>)
      .map(r => r.user_id)
      .sort();
  }

  // A DM request is no server row: the recipient reads the asker's
  // profile from the grant its deposit carries, not through here.

  it("join request: the admin and the owner are served the pending requester, a stranger nothing", () => {
    member("g-q", "GROUP", "owner", "owner", "ACCEPTED", "OWNER");
    member("g-q", "GROUP", "owner", "admin", "ACCEPTED", "ADMIN");
    member("g-q", "GROUP", "owner", "member", "ACCEPTED");
    member("g-q", "GROUP", "owner", "R", "PENDING", "MEMBER", "R");
    for (const u of ["owner", "admin", "member", "R"]) profile(u);
    expect(served("admin", "R")).toEqual(["R"]);
    expect(served("owner", "R")).toEqual(["R"]);
    // The requester serves itself to admins only (the keys it grants go to them alone).
    expect(served("stranger", "R")).toEqual([]);
  });

  it("join request: the requester is served the admins' and the owner's profiles, never a plain member's", () => {
    member("g-q", "GROUP", "owner", "owner", "ACCEPTED", "OWNER");
    member("g-q", "GROUP", "owner", "admin", "ACCEPTED", "ADMIN");
    member("g-q", "GROUP", "owner", "member", "ACCEPTED");
    member("g-q", "GROUP", "owner", "R", "PENDING", "MEMBER", "R");
    for (const u of ["owner", "admin", "member", "R"]) profile(u);
    // MUTATION: the role term dropped from the requester branch.
    expect(served("R", "owner", "admin", "member")).toEqual(["admin", "owner"]);
  });

  it("join request: withdrawn or rejected, the requester is served nothing of the group", () => {
    member("g-q", "GROUP", "owner", "admin", "ACCEPTED", "ADMIN");
    member("g-q", "GROUP", "owner", "R", "PENDING", "MEMBER", "R", "t");
    profile("admin");
    // MUTATION: the left_at term dropped — a withdrawn request keeps the admins open.
    expect(served("R", "admin")).toEqual([]);
    db.exec(
      `UPDATE conversation_participants SET left_at = NULL, acceptance_status = 'DECLINED' WHERE user_id = 'R'`,
    );
    expect(served("R", "admin")).toEqual([]);
  });
});
