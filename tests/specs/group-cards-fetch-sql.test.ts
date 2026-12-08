/**
 * group-cards.fetch's read, EXECUTED.
 *
 * The statement serverless/group-cards-fetch runs — written to
 * tests/vectors/group-cards-fetch-ops.json by its vectors_test.go, which fails when
 * the code stops producing it — run against a real SQLite with db/schema.server.sql.
 *
 * What it holds: the read serves the sealed card of an id only while that id is a
 * current, accepted member of the conversation asked about and visible there. It
 * asks that of the rows as they are, on every read — so it holds even for a row the
 * table's triggers would have deleted, which is why the rows here are planted with
 * the triggers out of the way. And every absence is the same absence: an id with no
 * row, a stranger, a member who left and a hidden member are all simply not there.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
const [READ] = JSON.parse(
  readFileSync(join(ROOT, "tests", "vectors", "group-cards-fetch-ops.json"), "utf8"),
) as { sql: string; args: [string, string] }[];
/** The ids the vector asks about, in the conversation it names. */
const ASKED = JSON.parse(READ.args[1]) as string[];

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  // The triggers that delete a row with its member's place or visibility are
  // tests/specs/group-card-keys-triggers-sql's subject. Dropped here so a row can
  // outlive what should have ended it: the read must not serve it all the same.
  for (const t of db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'group_card_keys_%'`,
    )
    .all() as { name: string }[]) {
    db.exec(`DROP TRIGGER ${t.name}`);
  }
  for (const u of ["a", "b", "c", "d", "e", "me"]) member(u, "g-1");
});
afterEach(() => db.close());

function member(u: string, g: string, acceptance: string | null = "ACCEPTED") {
  db.prepare(
    `INSERT INTO conversation_participants
       (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
     VALUES (?, ?, ?, 'MEMBER', 't', ?)`,
  ).run(`${g}:${u}`, g, u, acceptance);
}
const card = (u: string, g = "g-1", epoch = 1) =>
  db
    .prepare(`INSERT INTO group_card_keys VALUES (?, ?, ?, ?, ?)`)
    .run(g, u, `key-${g}`, epoch, `sealed-${g}-${u}`);
const participant = (u: string, set: string, g = "g-1") =>
  db.exec(
    `UPDATE conversation_participants SET ${set} WHERE conversation_id = '${g}' AND user_id = '${u}'`,
  );
const ghostTrail = (u: string, on: 0 | 1) =>
  db.prepare(`INSERT INTO user_settings (user_id, ghost_trail_enabled) VALUES (?, ?)`).run(u, on);
const served = (conversation = READ.args[0], ids: string[] = ASKED) =>
  db.prepare(READ.sql).all(conversation, JSON.stringify(ids)) as Record<string, unknown>[];
const servedIds = (conversation?: string, ids?: string[]) =>
  served(conversation, ids).map(r => r.user_id);

test("the vector asks about the members planted here, the caller itself and a stranger", () => {
  // A vector that stopped naming them would pass every case below on an empty list.
  expect(READ.args[0]).toBe("g-1");
  expect(ASKED).toEqual(["a", "b", "c", "d", "e", "me", "stranger"]);
});

describe("the rows of current, accepted, visible members", () => {
  test("a member's row is served whole: the id, the key id, the epoch, the sealed bytes", () => {
    card("a", "g-1", 3);
    expect(served()).toEqual([
      { user_id: "a", archive_key_id: "key-g-1", profile_epoch: 3, sealed: "sealed-g-1-a" },
    ]);
  });

  test("the caller's own row is served like any other", () => {
    card("me");
    expect(servedIds()).toEqual(["me"]);
  });

  test("an acceptance left NULL is an accepted member's", () => {
    card("a");
    participant("a", "acceptance_status = NULL");
    expect(servedIds()).toEqual(["a"]);
  });

  test("a member with no row is absent, and so is a stranger: nothing tells them apart", () => {
    card("a");
    // MUTATION: a LEFT JOIN from the ids — every id asked comes back, the empty ones marked.
    expect(servedIds()).toEqual(["a"]);
    expect(servedIds("g-1", ["b", "stranger"])).toEqual([]);
  });

  test("only the ids asked for are served", () => {
    for (const u of ["a", "b", "c"]) card(u);
    // MUTATION: the id list dropped — one call reads a whole group whatever it asked.
    expect(servedIds("g-1", ["b"])).toEqual(["b"]);
    expect(servedIds("g-1", [])).toEqual([]);
  });
});

describe("a row that outlived its member's place is not served", () => {
  test("a member who left", () => {
    card("a");
    card("b");
    participant("b", "left_at = 't2'");
    // MUTATION: `p.left_at IS NULL` dropped — a removed member's card is handed to whoever joins next.
    expect(servedIds()).toEqual(["a"]);
  });

  test.each(["PENDING", "DECLINED"])("a row whose acceptance is %s", acceptance => {
    card("a");
    card("c");
    participant("c", `acceptance_status = '${acceptance}'`);
    // MUTATION: the acceptance not asked.
    expect(servedIds()).toEqual(["a"]);
  });

  test("an account with no participant row in the group at all", () => {
    card("a");
    card("stranger");
    // MUTATION: the join to the member's own row dropped.
    expect(servedIds()).toEqual(["a"]);
  });

  test("a member of ANOTHER group whose row is in this one's table by id only", () => {
    member("far", "g-2");
    card("far", "g-1");
    // MUTATION: the join on the account alone — membership anywhere serves a row here.
    expect(servedIds("g-1", ["far"])).toEqual([]);
  });
});

describe("a hidden member's row is not served", () => {
  test("Ghost Trail on with no exception for the group", () => {
    card("a");
    card("d");
    ghostTrail("d", 1);
    // MUTATION: the visibility not asked — the answer names a member the member list hides.
    expect(servedIds()).toEqual(["a"]);
  });

  test("Ghost Trail on WITH an exception for this group is visible here", () => {
    card("d");
    ghostTrail("d", 1);
    participant("d", "ghost_trail_exempt = 1");
    expect(servedIds()).toEqual(["d"]);
  });

  test("an exception for another group does not show the member in this one", () => {
    card("d");
    ghostTrail("d", 1);
    member("d", "g-2");
    participant("d", "ghost_trail_exempt = 1", "g-2");
    // MUTATION: the exception read by account alone.
    expect(servedIds()).toEqual([]);
  });

  test("a hidden author's row is served, and no longer once its last message is deleted", () => {
    card("a");
    card("d");
    ghostTrail("d", 1);
    db.exec(`INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at, server_seq)
             VALUES ('m-1', 'g-1', 'd', 'x', 't', 1)`);
    // MUTATION: back to `NOT hidden` alone — the author's card is withheld from a newcomer.
    expect(servedIds()).toEqual(["a", "d"]);
    db.exec(`UPDATE messages SET deleted_at = 't2' WHERE message_id = 'm-1'`);
    expect(servedIds()).toEqual(["a"]);
  });

  test("a hidden member's standing reaction serves its row; removed, it does not", () => {
    card("d");
    ghostTrail("d", 1);
    db.exec(`INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at, server_seq)
             VALUES ('m-1', 'g-1', 'a', 'x', 't', 1)`);
    db.exec(`INSERT INTO message_reactions (reaction_id, message_id, user_id, emoji, created_at, server_seq)
             VALUES ('r-1', 'm-1', 'd', 'x', 't', 2)`);
    expect(servedIds()).toEqual(["d"]);
    db.exec(`UPDATE message_reactions SET removed = 1`);
    expect(servedIds()).toEqual([]);
  });

  test("Ghost Trail off, with or without a settings row, is visible", () => {
    card("a");
    card("e");
    ghostTrail("e", 0);
    expect(servedIds()).toEqual(["a", "e"]);
  });
});

describe("one conversation at a time", () => {
  test("a member's row in another group is not served for this one, nor this one's for the other", () => {
    for (const u of ["a", "b"]) member(u, "g-2");
    card("a", "g-1");
    card("a", "g-2", 5);
    card("b", "g-2");

    // MUTATION: the conversation left out of the WHERE — a member of one group reads the cards of every other.
    expect(served("g-1")).toEqual([
      { user_id: "a", archive_key_id: "key-g-1", profile_epoch: 1, sealed: "sealed-g-1-a" },
    ]);
    expect(servedIds("g-2")).toEqual(["a", "b"]);
    expect(served("g-2", ["a"])[0]).toMatchObject({ profile_epoch: 5, sealed: "sealed-g-2-a" });
  });
});
