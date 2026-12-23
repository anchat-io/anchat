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
 *
 * And where each topic stands: the higher of its newest event and what the
 * prune cleared of it, read in one statement.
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

describe("the conversations where the caller's own row still stands", () => {
  // Rows of the caller's own, each in a group of its own.
  const own = (
    conversationId: string,
    status: string,
    over: { leftAt?: string | null; requestedBy?: string | null; invitedBy?: string | null } = {},
    groupStatus: string | null = "ACTIVE",
  ) => {
    conversation(conversationId, groupStatus);
    db.prepare(
      `INSERT INTO conversation_participants
         (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status, requested_by, invited_by)
       VALUES (?, ?, ?, 'MEMBER', 't', ?, ?, ?, ?)`,
    ).run(
      `${conversationId}:${CALLER}`,
      conversationId,
      CALLER,
      over.leftAt ?? null,
      status,
      over.requestedBy ?? null,
      over.invitedBy ?? null,
    );
  };
  const listed = () => ids(read(VECTORS["own open conversations"]));

  beforeEach(() => {
    own("g-asked", "PENDING", { requestedBy: CALLER });
    own("g-invited", "PENDING", { invitedBy: OTHER });
    own("g-declined", "DECLINED", { requestedBy: CALLER, leftAt: "2026-12-01T00:00:00.000Z" });
    own("g-withdrawn", "PENDING", { requestedBy: CALLER, leftAt: "2026-12-01T00:00:00.000Z" });
    own("g-revoked", "PENDING", { invitedBy: OTHER, leftAt: "2026-12-01T00:00:00.000Z" });
    own("g-deleted", "PENDING", { requestedBy: CALLER }, "DELETED");
    // Another person's open request, in a group the caller is in and in one it is not.
    db.prepare(
      `INSERT INTO conversation_participants (conversation_id, user_id, joined_at, acceptance_status, requested_by)
       VALUES ('c1', 'asker', 't', 'PENDING', 'asker'), ('c-theirs', 'asker', 't', 'PENDING', 'asker')`,
    ).run();
    // A room of c1 the caller is in: paged as any conversation, never on the list.
    db.prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, status)
       VALUES ('room-1', 'CHANNEL', ?, 't', 't', 'ACTIVE')`,
    ).run(CALLER);
    member("room-1", CALLER);
  });

  it("names a membership, a pending request and a pending invitation, and nothing that ended or is someone else's", () => {
    // MUTATION: `left_at IS NULL` dropped — a declined, withdrawn or revoked row
    // named, and the device keeps it pending; the status filter dropped — a
    // deleted group's named.
    expect(listed()).toEqual(["c-later", "c1", "c2", "g-asked", "g-invited"]);
  });

  it("is exactly the groups among the ids every page of the conversations read serves", () => {
    const paged = [...pageOf(2, 0), ...pageOf(2, 2), ...pageOf(2, 4), ...pageOf(2, 6)].sort();
    expect(paged).toContain("room-1");
    const isGroup = (id: string) =>
      (
        db
          .prepare(`SELECT conversation_type FROM conversations WHERE conversation_id = ?`)
          .get(id) as {
          conversation_type: string;
        }
      ).conversation_type === "GROUP";
    // MUTATION: the GROUP term dropped — every room of every group on the list too.
    expect(listed()).toEqual(paged.filter(isGroup));
  });

  it("is one column, and nothing else", () => {
    for (const r of read(VECTORS["own open conversations"])) {
      expect(Object.keys(r)).toEqual(["conversation_id"]);
    }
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

describe("a topic stands at the higher of its newest event and its pruned mark", () => {
  const ACCOUNT = `user/${CALLER}/account`;
  const seqRow = (topic: string, next: number, pruned: number) =>
    db
      .prepare(`INSERT INTO event_seq (topic, next_seq, pruned_through) VALUES (?, ?, ?)`)
      .run(topic, next, pruned);
  const event = (topic: string, seq: number) =>
    db
      .prepare(
        `INSERT INTO events (topic, seq, type, data, server_timestamp) VALUES (?, ?, 'x', '{}', 1)`,
      )
      .run(topic, seq);
  /** What the function takes from the tip statement: the highest row per topic. */
  const tipsOf = () => {
    // MUTATION: the vector gone — the statement no longer reads the mark.
    expect(VECTORS.tips).toBeDefined();
    const out: Record<string, number> = {};
    for (const r of read(VECTORS.tips)) {
      const topic = r.topic as string;
      out[topic] = Math.max(out[topic] ?? 0, Number(r.max_seq));
    }
    return out;
  };

  it("reads the account topic, every event of which was pruned, at its mark", () => {
    seqRow(ACCOUNT, 4, 4);
    // MUTATION: the newest event alone — no row, the topic at 0.
    expect(tipsOf()).toEqual({ [ACCOUNT]: 4 });
  });

  it("reads a topic with events above its mark at its newest event", () => {
    seqRow(ACCOUNT, 7, 4);
    event(ACCOUNT, 6);
    event(ACCOUNT, 7);
    expect(tipsOf()).toEqual({ [ACCOUNT]: 7 });
  });

  it("reports nothing for a topic that never had a seq", () => {
    expect(tipsOf()).toEqual({});
  });

  it("carries a conversation's mark on its row, NULL for a group the caller only asked to join", () => {
    seqRow("conversation/c1", 9, 9);
    seqRow("conversation/c2", 9, 3);
    event("conversation/c2", 9);
    const marks = () =>
      Object.fromEntries(
        read(VECTORS.conversations).map(r => [
          r.conversation_id,
          [r.backfill_topic_tip, r.backfill_topic_pruned],
        ]),
      );
    // MUTATION: the mark column dropped — c1 pruned whole stands at 0.
    expect(marks()).toEqual({ c1: [null, 9], c2: [9, 3], "c-later": [null, null] });
    // The caller asks to join c1 instead: nothing of the group's activity.
    db.prepare(
      `DELETE FROM conversation_participants WHERE conversation_id = 'c1' AND user_id = ?`,
    ).run(CALLER);
    db.prepare(
      `INSERT INTO conversation_participants (conversation_id, user_id, joined_at, acceptance_status, requested_by)
       VALUES ('c1', ?, 't', 'PENDING', ?)`,
    ).run(CALLER, CALLER);
    // MUTATION: the CASE on the mark dropped — the requester learns the group's mark.
    expect(marks().c1).toEqual([null, null]);
  });

  it("carries no mark for an invitee who has not accepted, and nothing it was not told before", () => {
    seqRow("conversation/c1", 9, 5);
    event("conversation/c1", 9);
    // The caller was invited to c1 by another member, and has not accepted.
    db.prepare(
      `UPDATE conversation_participants SET acceptance_status = 'PENDING', requested_by = ?
        WHERE conversation_id = 'c1' AND user_id = ?`,
    ).run(OTHER, CALLER);
    const c1 = read(VECTORS.conversations).find(r => r.conversation_id === "c1");
    // Listed as before, with the tip it was served before: sync.deltas serves
    // the topic to an accepted participant alone, so its mark is not this one's.
    // MUTATION: the mark for every row the caller has — the invitee learns it.
    expect([c1?.backfill_topic_tip, c1?.backfill_topic_pruned]).toEqual([9, null]);
    // Accepted, the same row carries it.
    db.prepare(
      `UPDATE conversation_participants SET acceptance_status = 'ACCEPTED'
        WHERE conversation_id = 'c1' AND user_id = ?`,
    ).run(CALLER);
    expect(
      read(VECTORS.conversations).find(r => r.conversation_id === "c1")?.backfill_topic_pruned,
    ).toBe(5);
  });
});

describe("the requests, profile and blocks topics stand at their pruned marks alone", () => {
  const ACCOUNT = `user/${CALLER}/account`;
  const REQUESTS = `user/${CALLER}/requests`;
  const PROFILE = `user/${CALLER}/profile`;
  const BLOCKS = `user/${CALLER}/blocks`;
  const seqRow = (topic: string, next: number, pruned: number) =>
    db
      .prepare(`INSERT INTO event_seq (topic, next_seq, pruned_through) VALUES (?, ?, ?)`)
      .run(topic, next, pruned);
  const event = (topic: string, seq: number, type = "x") =>
    db
      .prepare(
        `INSERT INTO events (topic, seq, type, data, server_timestamp) VALUES (?, ?, ?, '{}', 1)`,
      )
      .run(topic, seq, type);
  /** What the function takes from the statement: the highest row per topic. */
  const tipsOf = () => {
    // MUTATION: the vector gone — no statement reads the marks.
    expect(VECTORS.tips_with_marks).toBeDefined();
    const out: Record<string, number> = {};
    for (const r of read(VECTORS.tips_with_marks)) {
      const topic = r.topic as string;
      out[topic] = Math.max(out[topic] ?? 0, Number(r.max_seq));
    }
    return out;
  };

  it("passes no event still in the log: a rejected request above the mark is pulled", () => {
    seqRow(ACCOUNT, 3, 0);
    event(ACCOUNT, 3);
    seqRow(REQUESTS, 9, 4);
    // The device's own request, rejected after the prune: still in the log.
    event(REQUESTS, 6, "join-request.rejected-self");
    event(REQUESTS, 9);
    // MUTATION: the requests topic read at its newest event — 9, past the
    // rejected request the snapshot does not carry.
    expect(tipsOf()).toEqual({ [ACCOUNT]: 3, [REQUESTS]: 4 });
  });

  it("stands at its mark when every event was pruned", () => {
    seqRow(REQUESTS, 4, 4);
    expect(tipsOf()).toEqual({ [REQUESTS]: 4 });
  });

  it("reads the profile and blocks topics at their marks, never their newest events", () => {
    seqRow(PROFILE, 12, 7);
    // A keyring written by another device after the prune: still in the log.
    event(PROFILE, 10, "keyring.updated");
    event(PROFILE, 12, "profile.updated");
    seqRow(BLOCKS, 3, 3);
    // MUTATION: a topic left out — the profile below its mark, the blocks at 0;
    // or read at its newest event — past the keyring the snapshot does not carry.
    expect(tipsOf()).toEqual({ [PROFILE]: 7, [BLOCKS]: 3 });
  });

  it("reports nothing for a topic never pruned, or that never had a seq", () => {
    seqRow(REQUESTS, 2, 0);
    event(REQUESTS, 2);
    // MUTATION: the `pruned_through > 0` dropped — a mark of 0 reported.
    expect(tipsOf()).toEqual({});
    db.prepare(`DELETE FROM events`).run();
    db.prepare(`DELETE FROM event_seq`).run();
    expect(tipsOf()).toEqual({});
  });
});
