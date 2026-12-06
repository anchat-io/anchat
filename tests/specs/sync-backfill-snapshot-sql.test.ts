/**
 * The snapshot's conversations and participants reads, EXECUTED.
 *
 * The statements serverless/sync-backfill sends — written to
 * tests/vectors/sync-backfill-snapshot-ops.json by its vectors_test.go, which
 * fails when the code stops producing them — run against a real SQLite with
 * db/schema.server.sql.
 *
 * The page's conversations are the ones the caller is still in. The caller's
 * folders, filings and backgrounds used to ride the same page; now
 * they are the account's own sealed records and no snapshot
 * carries them, nor any DM: every conversation here is a group.
 *
 * And the members the page lists: the participants read is an explicit column
 * list, so whether a member's Ghost Trail flag reaches a new device is decided
 * by that statement - the event that carried the grant is behind the cursor the
 * snapshot seeds - and so is what of each member's own state it serves: the
 * caller's own cursor and seen watermarks on the caller's row, and every other
 * member's published cursor and nothing else.
 *
 * And the join requests: a pending request is admins-only data. The
 * participants read serves nobody another person's request; the requests read
 * serves an owner or admin the open ones of the groups it administers.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");

interface Vector {
  name: string;
  sql: string;
  args: unknown[];
}
const VECTORS = Object.fromEntries(
  (
    JSON.parse(
      readFileSync(join(ROOT, "tests", "vectors", "sync-backfill-snapshot-ops.json"), "utf8"),
    ) as Vector[]
  ).map(v => [v.name, v]),
);

const CALLER = "user-1";
const OTHER = "user-2";

let db: DatabaseSync;

const conversation = (id: string, status: string | null = "ACTIVE") =>
  db
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, status)
       VALUES (?, ?, ?, 't', 't', ?)`,
    )
    .run(id, "GROUP", CALLER, status);
const member = (conversationId: string, userId: string, leftAt: string | null = null) =>
  db
    .prepare(
      `INSERT INTO conversation_participants (conversation_id, user_id, joined_at, left_at, acceptance_status)
       VALUES (?, ?, 't', ?, 'ACCEPTED')`,
    )
    .run(conversationId, userId, leftAt);
type Rows = Record<string, unknown>[];
const read = (v: Vector) => db.prepare(v.sql).all(...(v.args as never[])) as Rows;
/** The conversations read for a page of `limit` starting at `offset`. */
const pageOf = (limit: number, offset: number) =>
  ids(db.prepare(VECTORS.conversations.sql).all(CALLER, limit, offset) as Rows);

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  for (const id of [CALLER, OTHER]) {
    db.prepare(
      `INSERT INTO users (user_id, is_active, created_at, updated_at)
       VALUES (?, 1, 't', 't')`,
    ).run(id);
  }
  // What the vectors' page lists: c1 and c2, which the caller is in.
  conversation("c1");
  member("c1", CALLER);
  member("c1", OTHER);
  conversation("c2");
  member("c2", CALLER);
  member("c2", OTHER);
  // Conversations the caller has rows for and is NOT served:
  conversation("c-left"); // the caller left it
  member("c-left", CALLER, "2026-10-01T00:00:00.000Z");
  member("c-left", OTHER);
  conversation("c-removed", "DELETED"); // deleted for everyone
  member("c-removed", CALLER);
  conversation("c-theirs"); // never the caller's
  member("c-theirs", OTHER);
  conversation("c-later"); // the caller's, on another page
  member("c-later", CALLER);
  // The page is ordered by the newest message: c1 and c2 fill a page of two.
  const lastMessage = db.prepare(
    `UPDATE conversations SET last_message_at = ? WHERE conversation_id = ?`,
  );
  lastMessage.run("2026-10-30T00:00:00.000Z", "c1");
  lastMessage.run("2026-10-29T00:00:00.000Z", "c2");
  lastMessage.run("2026-10-01T00:00:00.000Z", "c-later");
});
afterEach(() => db.close());

function ids(rs: Rows): string[] {
  return rs.map(r => r.conversation_id as string).sort();
}
/** The ids the page's later reads are scoped by: the participants read's args, less the caller. */
const pageIds = () => (VECTORS.participants.args as string[]).slice(4, -3);

describe("the page's conversations are the ones the caller is still in", () => {
  it("lists c1 and c2 and none of the others", () => {
    // The page's later reads are scoped by this list (their args are the ids
    // the page would hold): the vectors and the data agree on what the page is.
    expect(pageOf(2, 0)).toEqual(pageIds());
    expect(pageIds()).toEqual(["c1", "c2"]);
  });

  it("holds c-later on the next page, and never a conversation the caller is out of", () => {
    expect(pageOf(2, 2)).toEqual(["c-later"]);
    expect(pageOf(50, 0)).toEqual(["c-later", "c1", "c2"]);
  });
});

describe("the members the page lists", () => {
  const flag = (conversationId: string, userId: string, exempt: number) =>
    db
      .prepare(
        `UPDATE conversation_participants SET ghost_trail_exempt = ?
          WHERE conversation_id = ? AND user_id = ?`,
      )
      .run(exempt, conversationId, userId);
  const flags = (rs: Rows) =>
    Object.fromEntries(rs.map(r => [`${r.conversation_id}/${r.user_id}`, r.ghost_trail_exempt]));

  it("carries each member's Ghost Trail flag, on and off told apart", () => {
    flag("c1", OTHER, 1); // lifted it in c1, not in c2

    // MUTATION: a column list without ghost_trail_exempt - a new device never
    // learns the exception and hides the member for good.
    expect(flags(read(VECTORS.participants))).toEqual({
      "c1/user-1": 0,
      "c1/user-2": 1,
      "c2/user-1": 0,
      "c2/user-2": 0,
    });
  });

  it("lists the page's conversations' current members only", () => {
    // c-left, c-removed, c-theirs and c-later are not on the page.
    expect(ids(read(VECTORS.participants))).toEqual(["c1", "c1", "c2", "c2"]);
    member("c1", "user-3", "2026-10-02T00:00:00.000Z"); // left c1: not listed, flag or not
    flag("c1", "user-3", 1);

    expect(Object.keys(flags(read(VECTORS.participants))).sort()).toEqual([
      "c1/user-1",
      "c1/user-2",
      "c2/user-1",
      "c2/user-2",
    ]);
  });
});

describe("what of each member's own state the page serves", () => {
  beforeEach(() => {
    // Both read further than they published (each read on while hidden), and
    // both hold their own seen watermarks and a mute.
    db.exec(`UPDATE conversation_participants
                SET last_read_message_id = 'own-' || user_id, last_read_seq = 90,
                    published_read_message_id = 'pub-' || user_id, published_read_seq = 40,
                    last_read_at = '2026-11-01T10:00:00.000Z',
                    last_seen_reaction_at = '2026-11-01T10:01:00.000Z',
                    last_seen_mention_at = '2026-11-01T10:02:00.000Z',
                    notifications_enabled = 0
              WHERE conversation_id = 'c1'`);
  });
  const row = (userId: string) =>
    read(VECTORS.participants).find(r => r.conversation_id === "c1" && r.user_id === userId)!;

  it("the caller's own row carries its own cursor and watermarks", () => {
    expect(row(CALLER)).toMatchObject({
      last_read_message_id: "own-user-1",
      last_read_seq: 90,
      last_seen_reaction_at: "2026-11-01T10:01:00.000Z",
      last_seen_mention_at: "2026-11-01T10:02:00.000Z",
    });
  });

  it("another member's row carries the published cursor and no watermark", () => {
    // MUTATION: `p.*` restored, or the caller test dropped from a watermark -
    // every member's device is handed the others' own read positions.
    expect(row(OTHER)).toMatchObject({
      last_read_message_id: "pub-user-2",
      last_read_seq: 40,
      last_seen_reaction_at: null,
      last_seen_mention_at: null,
    });
  });

  it("no row carries the read time or the mute", () => {
    for (const r of read(VECTORS.participants)) {
      expect(r).not.toHaveProperty("last_read_at");
      expect(r).not.toHaveProperty("notifications_enabled");
    }
  });
});

describe("a pending join request is admins-only data", () => {
  const ask = (
    conversationId: string,
    userId: string,
    status = "PENDING",
    leftAt: string | null = null,
  ) =>
    db
      .prepare(
        `INSERT INTO conversation_participants
           (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status, requested_by, server_seq)
         VALUES (?, ?, ?, 'MEMBER', 't', ?, ?, ?, 7)`,
      )
      .run(`${conversationId}:${userId}`, conversationId, userId, leftAt, status, userId);
  const invite = (conversationId: string, userId: string) =>
    db
      .prepare(
        `INSERT INTO conversation_participants
           (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, invited_by)
         VALUES (?, ?, ?, 'MEMBER', 't', 'PENDING', ?)`,
      )
      .run(`${conversationId}:${userId}`, conversationId, userId, OTHER);
  const people = (rs: Rows) => rs.map(r => `${r.conversation_id}/${r.user_id}`).sort();
  const role = (conversationId: string, userId: string, r: string) =>
    db
      .prepare(
        `UPDATE conversation_participants SET role = ? WHERE conversation_id = ? AND user_id = ?`,
      )
      .run(r, conversationId, userId);

  it("the participants read serves no other person's request — an invitation and the caller's own it does", () => {
    ask("c1", "asker");
    invite("c1", "invitee");
    // MUTATION: the filter dropped — every member's device stores the request.
    expect(people(read(VECTORS.participants))).toEqual([
      "c1/invitee",
      "c1/user-1",
      "c1/user-2",
      "c2/user-1",
      "c2/user-2",
    ]);
  });

  it("the caller's own request is theirs", () => {
    db.prepare(
      `DELETE FROM conversation_participants WHERE conversation_id = 'c1' AND user_id = ?`,
    ).run(CALLER);
    ask("c1", CALLER);
    expect(people(read(VECTORS.participants))).toContain(`c1/${CALLER}`);
  });

  it("a member whose status is NULL (accepted) is listed: a NULL never drops a row", () => {
    db.prepare(
      `UPDATE conversation_participants SET acceptance_status = NULL WHERE conversation_id = 'c1' AND user_id = ?`,
    ).run(OTHER);
    expect(people(read(VECTORS.participants))).toContain(`c1/${OTHER}`);
  });

  it("an owner or admin is served the open requests of the group, and nothing else", () => {
    role("c1", CALLER, "OWNER");
    ask("c1", "asker");
    ask("c1", "declined", "DECLINED", "2026-10-02T00:00:00.000Z");
    ask("c1", "withdrew", "PENDING", "2026-10-02T00:00:00.000Z");
    invite("c1", "invitee");
    ask("c-theirs", "elsewhere");

    // MUTATION: a closed request, an invitation, a member or another group served as a request.
    expect(people(read(VECTORS["join requests"]))).toEqual(["c1/asker"]);
    expect(read(VECTORS["join requests"])[0]).toEqual({
      participant_id: "c1:asker",
      conversation_id: "c1",
      user_id: "asker",
      role: "MEMBER",
      acceptance_status: "PENDING",
      joined_at: "t",
      left_at: null,
      invited_by: null,
      requested_by: "asker",
      server_seq: 7,
    });
  });

  it("a plain member, an admin still pending or one who left is served none", () => {
    ask("c1", "asker");
    expect(read(VECTORS["join requests"])).toEqual([]);
    role("c1", CALLER, "ADMIN");
    db.prepare(
      `UPDATE conversation_participants SET acceptance_status = 'PENDING' WHERE conversation_id = 'c1' AND user_id = ?`,
    ).run(CALLER);
    expect(read(VECTORS["join requests"])).toEqual([]);
    db.prepare(
      `UPDATE conversation_participants SET acceptance_status = 'ACCEPTED', left_at = 'gone' WHERE conversation_id = 'c1' AND user_id = ?`,
    ).run(CALLER);
    expect(read(VECTORS["join requests"])).toEqual([]);
  });

  describe("a group the caller only asked to join", () => {
    // The caller asks to join c1 instead of being in it.
    const askInstead = () => {
      db.prepare(
        `DELETE FROM conversation_participants WHERE conversation_id = 'c1' AND user_id = ?`,
      ).run(CALLER);
      ask("c1", CALLER);
    };
    const flagged = () =>
      Object.fromEntries(
        read(VECTORS.conversations).map(r => [
          r.conversation_id,
          [r.backfill_caller_requests, r.backfill_topic_tip],
        ]),
      );

    it("is listed, flagged, with no tip — a member's and an invitee's are not flagged", () => {
      askInstead();
      db.exec(`INSERT INTO events (topic, seq, type, data, server_timestamp)
               VALUES ('conversation/c1', 9, 'message.new', '{}', 1), ('conversation/c2', 4, 'message.new', '{}', 1)`);
      db.prepare(
        `UPDATE conversation_participants SET acceptance_status = 'PENDING', invited_by = ? WHERE conversation_id = 'c2' AND user_id = ?`,
      ).run(OTHER, CALLER);
      // MUTATION: the flag or the CASE on the tip dropped — the requester's page
      // is served the whole row, and the group's activity.
      expect(flagged()).toEqual({ c1: [1, null], c2: [0, 4], "c-later": [0, null] });
    });

    it("the participants read serves the requester its own row alone", () => {
      askInstead();
      // MUTATION: the `p.user_id = ? OR NOT EXISTS (… me …)` term dropped — the
      // requester reads who is in the group, its admins and their read positions.
      expect(people(read(VECTORS.participants))).toEqual([
        `c1/${CALLER}`,
        `c2/${CALLER}`,
        `c2/${OTHER}`,
      ]);
    });

    it("an invitee is still shown the group it is invited to", () => {
      db.prepare(
        `UPDATE conversation_participants SET acceptance_status = 'PENDING', invited_by = ? WHERE conversation_id = 'c1' AND user_id = ?`,
      ).run(OTHER, CALLER);
      expect(people(read(VECTORS.participants))).toContain(`c1/${OTHER}`);
    });
  });
});

describe("the caller's settings row", () => {
  const settingsOf = (ghost: number, receipts: number) => {
    db.prepare(
      `INSERT INTO user_settings (user_id, ghost_trail_enabled, read_receipts_enabled, invite_code_tag)
       VALUES (?, ?, ?, 'tag')`,
    ).run(CALLER, ghost, receipts);
    return read(VECTORS.settings)[0];
  };

  // An older build binds the key and gates its direct and private-group receipts on it.
  it("serves the retired receipts switch as the inverse of Ghost Trail, whatever is stored", () => {
    // MUTATION: the stored column served — an account left with the two flags
    // disagreeing stays split on every older device that restores from a snapshot.
    expect(settingsOf(1, 1)).toMatchObject({ ghost_trail_enabled: 1, read_receipts_enabled: 0 });
  });

  it("serves it on again with Ghost Trail off, the stored column left off", () => {
    expect(settingsOf(0, 0)).toMatchObject({ ghost_trail_enabled: 0, read_receipts_enabled: 1 });
  });

  it("serves whether a pair code is held, never its tag", () => {
    const row = settingsOf(0, 1);
    expect(row.invite_code_set).toBe(1);
    expect(row).not.toHaveProperty("invite_code_tag");
  });
});
