/**
 * oramahost.IsAdmin's statement, EXECUTED.
 *
 * The exact statement the Go helper reads — written to
 * tests/vectors/is-admin-ops.json by serverless/oramahost/isadmin_test.go, which
 * fails when the code stops producing it — run against a real SQLite with
 * db/schema.server.sql. What each case holds is the rule: admin rights are read
 * off an OWNER or ADMIN row of a CURRENT, ACCEPTED member. A row still PENDING
 * — an invitation, or a join request such as an evicted owner's — carries the
 * role it was written with and no right to use it.
 *
 * And in a room the right is the GROUP's, read from the group's row
 * alone: the room's own participant row says only that the member is in the
 * room and grants nothing, whatever role it holds.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
const [IS_ADMIN] = JSON.parse(
  readFileSync(join(ROOT, "tests", "vectors", "is-admin-ops.json"), "utf8"),
) as { sql: string }[];

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
           VALUES ('conv-1', 'GROUP', 'owner', 't', 't'), ('room-1', 'CHANNEL', 'owner', 't', 't');
           INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
           VALUES ('r1', 'room-1', 'conv-1', 'one', 'owner', 't');`);
});
afterEach(() => db.close());

const row = (
  conv: string,
  user: string,
  role: string,
  status: string | null,
  leftAt: string | null = null,
) =>
  db
    .prepare(
      `INSERT INTO conversation_participants
         (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status)
       VALUES (?, ?, ?, ?, 't', ?, ?)`,
    )
    .run(`${conv}:${user}`, conv, user, role, leftAt, status);

/** The statement as the helper runs it: a row back is an admin. */
const isAdmin = (conv: string, user: string) =>
  db.prepare(IS_ADMIN.sql).all(user, conv, conv).length > 0;

describe("admin rights need an ACCEPTED membership", () => {
  test("an ACCEPTED OWNER and an ACCEPTED ADMIN are admins", () => {
    row("conv-1", "owner", "OWNER", "ACCEPTED");
    row("conv-1", "admin", "ADMIN", "ACCEPTED");

    expect(isAdmin("conv-1", "owner")).toBe(true);
    expect(isAdmin("conv-1", "admin")).toBe(true);
  });

  test("a row that never had an acceptance status (before it existed) still is one", () => {
    row("conv-1", "legacy", "ADMIN", null);

    expect(isAdmin("conv-1", "legacy")).toBe(true);
  });

  test("a PENDING OWNER is no admin: an evicted owner's request does not approve itself", () => {
    row("conv-1", "owner", "OWNER", "PENDING");

    expect(isAdmin("conv-1", "owner")).toBe(false);
  });

  test("a PENDING ADMIN is no admin: an invitee promoted meanwhile is not one until they accept", () => {
    row("conv-1", "invitee", "ADMIN", "PENDING");

    expect(isAdmin("conv-1", "invitee")).toBe(false);
  });

  test("a DECLINED row is no admin", () => {
    row("conv-1", "declined", "ADMIN", "DECLINED");

    expect(isAdmin("conv-1", "declined")).toBe(false);
  });

  test("an ACCEPTED ADMIN who has left is no admin", () => {
    row("conv-1", "gone", "ADMIN", "ACCEPTED", "earlier");

    expect(isAdmin("conv-1", "gone")).toBe(false);
  });

  test("a plain MEMBER is no admin", () => {
    row("conv-1", "member", "MEMBER", "ACCEPTED");

    expect(isAdmin("conv-1", "member")).toBe(false);
  });

  test("a room inherits its parent group's admins — accepted ones only", () => {
    row("conv-1", "admin", "ADMIN", "ACCEPTED");
    row("conv-1", "pending", "ADMIN", "PENDING");
    row("room-1", "admin", "MEMBER", "ACCEPTED");
    row("room-1", "pending", "MEMBER", "ACCEPTED");

    expect(isAdmin("room-1", "admin")).toBe(true);
    expect(isAdmin("room-1", "pending")).toBe(false);
  });
});

describe("a member's right in a room is their right in the group, from the group's row alone", () => {
  test("a member demoted in the group is no admin of its rooms, whatever an old room row says", () => {
    row("conv-1", "demoted", "MEMBER", "ACCEPTED");
    row("room-1", "demoted", "ADMIN", "ACCEPTED");

    expect(isAdmin("room-1", "demoted")).toBe(false);
    expect(isAdmin("conv-1", "demoted")).toBe(false);
  });

  test("a stale OWNER on a room row is no right either", () => {
    row("conv-1", "former", "MEMBER", "ACCEPTED");
    row("room-1", "former", "OWNER", "ACCEPTED");

    expect(isAdmin("room-1", "former")).toBe(false);
  });

  test("an ADMIN of the group is admin in its room even when the room row says MEMBER", () => {
    row("conv-1", "admin", "ADMIN", "ACCEPTED");
    row("room-1", "admin", "MEMBER", "ACCEPTED");

    expect(isAdmin("room-1", "admin")).toBe(true);
  });

  test("an ADMIN of the group with no row in the room at all is still its admin", () => {
    row("conv-1", "admin", "ADMIN", "ACCEPTED");

    expect(isAdmin("room-1", "admin")).toBe(true);
  });

  test("the OWNER of the group is admin in every one of its rooms", () => {
    db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
             VALUES ('room-2', 'CHANNEL', 'owner', 't', 't');
             INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
             VALUES ('r2', 'room-2', 'conv-1', 'two', 'owner', 't');`);
    row("conv-1", "owner", "OWNER", "ACCEPTED");
    row("room-1", "owner", "MEMBER", "ACCEPTED");

    expect(isAdmin("room-1", "owner")).toBe(true);
    expect(isAdmin("room-2", "owner")).toBe(true);
  });

  test("a PENDING group row grants nothing in a room, whatever the room row says", () => {
    row("conv-1", "pending", "ADMIN", "PENDING");
    row("room-1", "pending", "ADMIN", "ACCEPTED");

    expect(isAdmin("room-1", "pending")).toBe(false);
  });

  test("an admin who left the group is no admin of its rooms", () => {
    row("conv-1", "gone", "ADMIN", "ACCEPTED", "earlier");
    row("room-1", "gone", "ADMIN", "ACCEPTED");

    expect(isAdmin("room-1", "gone")).toBe(false);
  });

  test("an admin of one group is no admin of another group's room", () => {
    db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
             VALUES ('conv-2', 'GROUP', 'owner', 't', 't')`);
    row("conv-2", "elsewhere", "ADMIN", "ACCEPTED");

    expect(isAdmin("room-1", "elsewhere")).toBe(false);
  });
});
