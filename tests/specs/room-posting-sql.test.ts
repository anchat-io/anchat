/**
 * Who posts in a read-only room, EXECUTED.
 *
 * serverless/oramahost/roomposting_test.go writes the read before a commit,
 * the condition a commit's guard holds and its refusal to
 * tests/vectors/room-posting-ops.json; these run them against a real SQLite
 * with db/schema.server.sql. The right is the GOVERNING group's accepted,
 * current owner's or admin's: never the room's own row, never a pending one.
 * A conversation that is no room, and a room open to members, are open.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");

const VECTORS = Object.fromEntries(
  (
    JSON.parse(readFileSync(join(ROOT, "tests", "vectors", "room-posting-ops.json"), "utf8")) as {
      name: string;
      sql: string;
      args: unknown[];
    }[]
  ).map(v => [v.name, v]),
);

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, status)
           VALUES ('g-1', 'GROUP', 'user-9', 't', 't', 'ACTIVE'), ('room-c', 'CHANNEL', 'user-9', 't', 't', 'ACTIVE');
           INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at, posting_admins_only)
           VALUES ('room-1', 'room-c', 'g-1', 'Announcements', 'user-9', 't', 1);
           -- The member's row in the room says OWNER (a legacy room row): it grants nothing.
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
           VALUES ('room-c:user-1', 'room-c', 'user-1', 'OWNER', 't', 'ACCEPTED');`);
});
afterEach(() => db.close());

const run = (name: string) => {
  const v = VECTORS[name];
  return db.prepare(v.sql).all(...(v.args as never[])) as Record<string, unknown>[];
};
const groupRole = (role: string, acceptance = "ACCEPTED", leftAt: string | null = null) =>
  db
    .prepare(
      `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, left_at)
       VALUES ('g-1:user-1', 'g-1', 'user-1', ?, 't', ?, ?)`,
    )
    .run(role, acceptance, leftAt);
const mayPost = () => run("may post")[0]?.ok === 1;
const mayNotPostRead = () => run("may not post").length === 1;
const refusal = () => JSON.parse(String(run("refusal")[0]?.answer)) as Record<string, unknown>;

describe("a read-only room", () => {
  test.each([
    ["OWNER", "ACCEPTED", null, true],
    ["ADMIN", "ACCEPTED", null, true],
    ["ADMIN", null, null, true],
    ["MEMBER", "ACCEPTED", null, false],
    ["ADMIN", "PENDING", null, false],
    ["ADMIN", "ACCEPTED", "t2", false],
  ])(
    "the group's %s (%s, left %s): may post %s — the read and the guard agree",
    (role, acceptance, leftAt, may) => {
      groupRole(role, acceptance as string, leftAt);

      // MUTATION: the room's own row read for the role — its OWNER row lets
      // every member post.
      expect(mayPost()).toBe(may);
      expect(mayNotPostRead()).toBe(!may);
    },
  );

  test("refuses ROOM_READ_ONLY by its reason, and nothing else when the rule holds", () => {
    groupRole("MEMBER");
    expect(refusal()).toEqual({
      result: null,
      error: {
        code: "ROOM_READ_ONLY",
        message: "posting_admins_only",
        retryable: false,
        details: { reason: "posting_admins_only" },
      },
    });

    db.exec(
      `UPDATE conversation_participants SET role = 'ADMIN' WHERE participant_id = 'g-1:user-1'`,
    );
    expect(refusal()).toMatchObject({ error: { code: "CONFLICT", message: "otherwise" } });
  });
});

describe("open to every member", () => {
  test("a room open to members", () => {
    groupRole("MEMBER");
    db.exec(`UPDATE group_rooms SET posting_admins_only = 0`);

    expect(mayPost()).toBe(true);
    expect(mayNotPostRead()).toBe(false);
  });

  test("a conversation that is no room — a group's General, a DM", () => {
    db.exec(`DELETE FROM group_rooms`);

    expect(mayPost()).toBe(true);
    expect(mayNotPostRead()).toBe(false);
  });
});
