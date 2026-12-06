/**
 * ONE DEFINITION OF "HIDDEN", EXECUTED (serverless/oramahost/ghosttrail.go).
 *
 * The predicate every server site asks — Ghost Trail on, and no exception for
 * the conversation's group — run on a real SQLite with db/schema.server.sql,
 * from tests/vectors/ghost-trail-predicate-ops.json (written by
 * ghosttrail_test.go, which fails when the code stops producing it):
 *   - its truth table: on and off, an exception on the group or none, asked for
 *     the group or one of its rooms, an exception whose membership ended;
 *   - its agreement with the group-card triggers (migration 0341), which delete
 *     a member's card the moment the member becomes hidden in a group: after any
 *     change the triggers react to, a card stands exactly where the predicate
 *     says the member is not hidden.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
const VECTORS = Object.fromEntries(
  (
    JSON.parse(
      readFileSync(join(ROOT, "tests", "vectors", "ghost-trail-predicate-ops.json"), "utf8"),
    ) as { name: string; sql: string }[]
  ).map(v => [v.name, v.sql]),
);

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
           VALUES ('r-1', 'room-1', 'g-1', 'Room', 'owner', 't')`);
});
afterEach(() => db.close());

const hidden = (user: string, conv: string): boolean =>
  (
    db.prepare(VECTORS["hidden in"]).get(user, user, conv, conv) as {
      hidden: number;
    }
  ).hidden === 1;

function member(user: string, conv: string, exempt: 0 | 1, left = false) {
  db.prepare(
    `INSERT INTO conversation_participants
       (participant_id, conversation_id, user_id, role, joined_at, ghost_trail_exempt, left_at)
     VALUES (?, ?, ?, 'MEMBER', 't', ?, ?)`,
  ).run(`${conv}:${user}`, conv, user, exempt, left ? "t2" : null);
}
function settings(user: string, ghost: 0 | 1) {
  db.prepare(
    `INSERT INTO user_settings (user_id, ghost_trail_enabled) VALUES (?, ?)
     ON CONFLICT(user_id) DO UPDATE SET ghost_trail_enabled = excluded.ghost_trail_enabled`,
  ).run(user, ghost);
}

describe("the truth table", () => {
  test("no settings row: never turned on, not hidden", () => {
    member("u", "g-1", 0);
    expect(hidden("u", "g-1")).toBe(false);
  });

  test("Ghost Trail off: not hidden, in the group or a room", () => {
    member("u", "g-1", 0);
    settings("u", 0);
    expect([hidden("u", "g-1"), hidden("u", "room-1")]).toEqual([false, false]);
  });

  test("on, no exception: hidden in the group and in its rooms", () => {
    member("u", "g-1", 0);
    member("u", "room-1", 0);
    settings("u", 1);
    expect([hidden("u", "g-1"), hidden("u", "room-1")]).toEqual([true, true]);
  });

  test("on, an exception on the group: visible in the group and in its rooms", () => {
    member("u", "g-1", 1);
    member("u", "room-1", 0);
    settings("u", 1);
    // MUTATION: the exception read on the row's own conversation — a room
    // stays hidden under its group's exception.
    expect([hidden("u", "g-1"), hidden("u", "room-1")]).toEqual([false, false]);
  });

  test("on, a flag on a room's own row lifts nothing: the group is the unit", () => {
    member("u", "g-1", 0);
    member("u", "room-1", 1);
    settings("u", 1);
    expect(hidden("u", "room-1")).toBe(true);
  });

  test("on, an exception whose membership ended lifts nothing", () => {
    member("u", "g-1", 1, true);
    settings("u", 1);
    // MUTATION: `left_at IS NULL` dropped — a stale flag on a left row unhides.
    expect(hidden("u", "g-1")).toBe(true);
  });

  test("the flag is ghost_trail_enabled and no other column", () => {
    member("u", "g-1", 0);
    db.prepare(
      `INSERT INTO user_settings (user_id, ghost_trail_enabled, read_receipts_enabled, wallet_cloak_enabled)
       VALUES ('u', 0, 0, 1)`,
    ).run();
    // MUTATION: another column read for the flag (the retired receipts switch,
    // or a neighbour).
    expect(hidden("u", "g-1")).toBe(false);
    expect((db.prepare(VECTORS["ghost trail on"]).get("u") as { ghost: number }).ghost).toBe(0);
  });
});

describe("agreement with the group-card triggers", () => {
  const card = (user: string) =>
    db
      .prepare(
        `INSERT INTO group_card_keys (conversation_id, user_id, archive_key_id, profile_epoch, sealed)
         VALUES ('g-1', ?, 'k', 1, 's')`,
      )
      .run(user);
  const cardStands = (user: string) =>
    db.prepare(`SELECT 1 FROM group_card_keys WHERE user_id = ?`).get(user) !== undefined;

  for (const exempt of [0, 1] as const) {
    test(`Ghost Trail turned on, exception ${exempt}: a card stands exactly where the member is not hidden`, () => {
      member("u", "g-1", exempt);
      settings("u", 0);
      card("u");

      settings("u", 1);

      expect(cardStands("u")).toBe(!hidden("u", "g-1"));
    });
  }

  test("an exception taken back while Ghost Trail is on: the card goes and the member is hidden", () => {
    member("u", "g-1", 1);
    settings("u", 1);
    card("u");
    expect(cardStands("u")).toBe(!hidden("u", "g-1"));

    db.exec(`UPDATE conversation_participants SET ghost_trail_exempt = 0 WHERE user_id = 'u'`);

    expect(cardStands("u")).toBe(false);
    expect(hidden("u", "g-1")).toBe(true);
  });
});
