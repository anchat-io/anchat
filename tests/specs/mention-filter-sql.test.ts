/**
 * WHO A MESSAGE MAY MENTION, EXECUTED (oramahost.MentionableQuery, the read
 * message-create and message-edit cut a message's `mentioned_user_ids` with).
 *
 * The statement, from tests/vectors/ghost-trail-predicate-ops.json (written by
 * ghosttrail_test.go), run on db/schema.server.sql: a mention stays only for a
 * current, accepted member of the conversation who is not hidden there by
 * Ghost Trail (an exception on the conversation's group, a room asking for its
 * group, lifts that), in the order the sender wrote them.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
const MENTIONABLE = (
  JSON.parse(
    readFileSync(join(ROOT, "tests", "vectors", "ghost-trail-predicate-ops.json"), "utf8"),
  ) as { name: string; sql: string }[]
).find(v => v.name === "mentionable")!.sql;

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
           VALUES ('r-1', 'room-1', 'g-1', 'Room', 'owner', 't')`);
});
afterEach(() => db.close());

function member(
  conv: string,
  user: string,
  opts: { status?: string; left?: boolean; exempt?: 0 | 1 } = {},
) {
  db.prepare(
    `INSERT INTO conversation_participants
       (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, left_at, ghost_trail_exempt)
     VALUES (?, ?, ?, 'MEMBER', 't', ?, ?, ?)`,
  ).run(
    `${conv}:${user}`,
    conv,
    user,
    opts.status ?? "ACCEPTED",
    opts.left ? "t2" : null,
    opts.exempt ?? 0,
  );
}
const ghost = (user: string) =>
  db.prepare(`INSERT INTO user_settings (user_id, ghost_trail_enabled) VALUES (?, 1)`).run(user);
const kept = (conv: string, ids: string[]) =>
  (db.prepare(MENTIONABLE).all(JSON.stringify(ids), conv, conv, conv) as { user_id: string }[]).map(
    r => r.user_id,
  );

test("a hidden member, a non-member, a pending invitee and a member who left are cut; the rest stay in order", () => {
  member("g-1", "visible");
  member("g-1", "hidden");
  ghost("hidden");
  member("g-1", "invited", { status: "PENDING" });
  member("g-1", "gone", { left: true });
  member("g-1", "excepted", { exempt: 1 });
  ghost("excepted");

  // MUTATION: the NOT dropped from the hidden test — the hidden member kept, the
  // visible cut.
  expect(kept("g-1", ["excepted", "hidden", "stranger", "invited", "gone", "visible"])).toEqual([
    "excepted",
    "visible",
  ]);
});

test("in a room, the group's exception lifts it and the room's own row does not", () => {
  member("g-1", "ex", { exempt: 1 });
  member("room-1", "ex");
  member("room-1", "roomflag", { exempt: 1 });
  member("g-1", "roomflag");
  ghost("ex");
  ghost("roomflag");

  expect(kept("room-1", ["ex", "roomflag"])).toEqual(["ex"]);
});

test("a member of another conversation is no member here", () => {
  member("other", "elsewhere");
  expect(kept("g-1", ["elsewhere"])).toEqual([]);
});
