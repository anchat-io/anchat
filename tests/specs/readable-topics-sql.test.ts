/**
 * What a caller may hear, read once for every topic — EXECUTED.
 *
 * The router judges a subscribe frame, and re-judges every private bridge once a
 * minute, from two set reads (`oh.ReadReadableTopics`). They must answer exactly
 * what the per-topic reads answer (ParticipationOf, IsAdminSQL) for every
 * conversation and every caller: a set that allowed more would bridge a topic
 * TopicAccess refuses, one that allowed less would tear down a member's chat.
 * The statements are the server's own (tests/vectors/readable-topics-ops.json,
 * oramahost/readabletopics_test.go), run against db/schema.server.sql.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
const SQL = new Map(
  (
    JSON.parse(
      readFileSync(join(ROOT, "tests", "vectors", "readable-topics-ops.json"), "utf8"),
    ) as Array<{ name: string; sql: string }>
  ).map(v => [v.name, v.sql]),
);
const sql = (name: string): string => {
  const s = SQL.get(name);
  if (!s) throw new Error(`no vector ${name}`);
  return s;
};

let db: DatabaseSync;
let n = 0;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});
afterEach(() => db.close());

function row(
  conversation: string,
  user: string,
  role: string,
  status: string | null = "ACCEPTED",
  left: string | null = null,
) {
  db.prepare(
    `INSERT INTO conversation_participants
       (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, left_at)
     VALUES (?, ?, ?, ?, ?, '2026-11-01T00:00:00.000Z', ?)`,
  ).run(`p${n++}`, conversation, user, role, status, left);
}

function room(conversation: string, parent: string) {
  db.prepare(
    `INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
     VALUES (?, ?, ?, 'r', 'x', '2026-11-01T00:00:00.000Z')`,
  ).run(`room-${conversation}`, conversation, parent);
}

const CONVERSATIONS = ["g1", "g2", "r1", "r2", "dm", "ghost"];
const USERS = [
  "owner",
  "admin",
  "member",
  "pending",
  "left",
  "roomAdmin",
  "nullStatus",
  "stranger",
];

beforeEach(() => {
  row("g1", "owner", "OWNER");
  row("g1", "admin", "ADMIN");
  row("g1", "member", "MEMBER");
  row("g1", "pending", "ADMIN", "PENDING");
  row("g1", "left", "ADMIN", "ACCEPTED", "2026-11-02T00:00:00.000Z");
  row("g1", "nullStatus", "ADMIN", null);
  room("r1", "g1");
  room("r2", "g2");
  row("r1", "member", "MEMBER");
  row("r1", "admin", "MEMBER");
  // A room's own ADMIN row grants nothing: only its group's.
  row("r1", "roomAdmin", "ADMIN");
  row("g2", "roomAdmin", "MEMBER");
  row("r2", "roomAdmin", "ADMIN");
  row("dm", "member", "MEMBER");
  row("dm", "stranger", "MEMBER", "PENDING");
});

const set = (name: string, args: string[]): Set<string> =>
  new Set(
    (db.prepare(sql(name)).all(...args) as Array<{ conversation_id: string }>).map(
      r => r.conversation_id,
    ),
  );

it("the member set is ParticipationOf for every conversation and caller", () => {
  for (const user of USERS) {
    const members = set("member_set", [user]);
    for (const c of CONVERSATIONS) {
      const one = db.prepare(sql("participation")).all(c, user).length > 0;
      // MUTATION: PENDING or a left row in the set — a requester hears the group.
      expect([user, c, members.has(c)]).toEqual([user, c, one]);
    }
  }
});

it("the administered set is IsAdminSQL for every conversation and caller, rooms by their group", () => {
  for (const user of USERS) {
    const admins = set("admin_set", [user, user]);
    for (const c of CONVERSATIONS) {
      const one = db.prepare(sql("is_admin")).all(user, c, c).length > 0;
      // MUTATION: a room's own ADMIN row read as authority — roomAdmin hears r2's admins.
      expect([user, c, admins.has(c)]).toEqual([user, c, one]);
    }
  }
  // The rule, stated: the group's owner and admins hear the group and its room.
  expect([...set("admin_set", ["admin", "admin"])].sort()).toEqual(["g1", "r1"]);
  expect([...set("admin_set", ["roomAdmin", "roomAdmin"])]).toEqual([]);
});
