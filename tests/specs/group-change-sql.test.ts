/**
 * A vanishing owner's group, as its commit changes it, EXECUTED.
 *
 * The exact statements oramahost's GroupChange commits for one group — written
 * to tests/vectors/group-change-ops.json by groupownership_vectors_test.go,
 * which fails when the code stops producing them — run against a real SQLite
 * with db/schema.server.sql. What each case holds is the rule: the group goes
 * to its successor, or is deleted, in one commit with its event and every
 * member's copy — only while it is still the owner's and, for a hand-over, the
 * successor still one of its admins; refused, nothing of it is written, and its
 * part record says so.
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
    JSON.parse(readFileSync(join(ROOT, "tests", "vectors", "group-change-ops.json"), "utf8")) as {
      name: string;
      ops: Op[];
    }[]
  ).map(v => [v.name, v.ops]),
);

let db: DatabaseSync;
type Rows = Record<string, unknown>[];

function committed(ops: Op[]) {
  db.exec("BEGIN");
  for (const op of ops) {
    const st = db.prepare(op.sql);
    const args = (op.args ?? []) as never[];
    if (op.kind === "query") st.all(...args);
    else st.run(...args);
  }
  db.exec("COMMIT");
}
const all = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...(args as never[])) as Rows;
const one = (sql: string, ...args: unknown[]) => all(sql, ...args)[0];
const json = (v: unknown) => JSON.parse(String(v)) as Record<string, unknown>;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, status)
           VALUES ('g1', 'GROUP', 'owner', 't', 't', 'ACTIVE');
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
           VALUES ('g1:owner', 'g1', 'owner', 'OWNER', 't', 'ACCEPTED'),
                  ('g1:a-2', 'g1', 'a-2', 'ADMIN', 't', 'ACCEPTED'),
                  ('g1:m', 'g1', 'm', 'MEMBER', 't', 'ACCEPTED');`);
});
afterEach(() => db.close());

const part = () =>
  one(`SELECT applied, server_seq FROM idempotency_log WHERE op = 'account.vanish.group'`);
const nothingWritten = () => {
  expect(all(`SELECT * FROM events`)).toEqual([]);
  expect(all(`SELECT * FROM fanout_owed`)).toEqual([]);
  expect(part()).toEqual({ applied: 0, server_seq: null });
};

describe("a vanishing owner's group handed to its admin", () => {
  test("moves to the successor, the owner leaves, every member is told at the conversation's seq", () => {
    committed(VECTORS["hand g1 to a-2"]);

    expect(
      one(`SELECT created_by FROM conversations WHERE conversation_id = 'g1'`)?.created_by,
    ).toBe("a-2");
    expect(
      all(
        `SELECT user_id, role, left_at IS NOT NULL AS left FROM conversation_participants ORDER BY user_id`,
      ),
    ).toEqual([
      { user_id: "a-2", role: "OWNER", left: 0 },
      { user_id: "m", role: "MEMBER", left: 0 },
      { user_id: "owner", role: "MEMBER", left: 1 },
    ]);
    expect(part()).toEqual({ applied: 1, server_seq: 1 });
    const ev = all(`SELECT topic, seq, type, data FROM events ORDER BY topic`);
    expect(ev.map(e => [e.topic, e.seq, e.type])).toEqual([
      ["conversation/g1", 1, "conversation.owner-changed"],
      ["user/a-2/feed", 1, "conversation.owner-changed"],
      ["user/m/feed", 1, "conversation.owner-changed"],
      ["user/owner/feed", 1, "conversation.owner-changed"],
    ]);
    // Every copy carries the conversation's seq: the old owner's membership
    // closes on that axis.
    for (const e of ev) expect(json(e.data).server_seq).toBe(1);
    expect(all(`SELECT part, topic, kind FROM fanout_owed ORDER BY topic`)).toEqual([
      { part: "#home", topic: "conversation/g1", kind: "wake" },
      { part: "g1", topic: "user/a-2/feed", kind: "wake" },
      { part: "g1", topic: "user/m/feed", kind: "wake" },
      { part: "g1", topic: "user/owner/feed", kind: "wake" },
    ]);
  });

  test("a group another of the owner's devices handed over meanwhile is left as it stands", () => {
    db.exec(`UPDATE conversations SET created_by = 'm' WHERE conversation_id = 'g1'`);

    committed(VECTORS["hand g1 to a-2"]);

    // MUTATION: the change unguarded — the vanish announces a successor the
    // server never made.
    expect(
      one(`SELECT created_by FROM conversations WHERE conversation_id = 'g1'`)?.created_by,
    ).toBe("m");
    expect(all(`SELECT role FROM conversation_participants WHERE user_id = 'a-2'`)).toEqual([
      { role: "ADMIN" },
    ]);
    nothingWritten();
  });

  test("a successor who left since the group was read is never handed it", () => {
    db.exec(`UPDATE conversation_participants SET left_at = 't2' WHERE user_id = 'a-2'`);

    committed(VECTORS["hand g1 to a-2"]);

    // MUTATION: the successor unguarded — created_by moves to someone not in
    // the group, and no member can transfer or delete it again.
    expect(
      one(`SELECT created_by FROM conversations WHERE conversation_id = 'g1'`)?.created_by,
    ).toBe("owner");
    expect(all(`SELECT left_at FROM conversation_participants WHERE user_id = 'owner'`)).toEqual([
      { left_at: null },
    ]);
    nothingWritten();
  });

  test("a successor demoted since is never handed it", () => {
    db.exec(`UPDATE conversation_participants SET role = 'MEMBER' WHERE user_id = 'a-2'`);

    committed(VECTORS["hand g1 to a-2"]);

    expect(
      one(`SELECT created_by FROM conversations WHERE conversation_id = 'g1'`)?.created_by,
    ).toBe("owner");
    nothingWritten();
  });
});

describe("a vanishing owner's group with no admin to take it", () => {
  test("is deleted for everyone in it, who are each told", () => {
    committed(VECTORS["delete g1"]);

    expect(one(`SELECT status FROM conversations WHERE conversation_id = 'g1'`)?.status).toBe(
      "DELETED",
    );
    expect(all(`SELECT user_id FROM conversation_participants WHERE left_at IS NULL`)).toEqual([]);
    expect(part()).toEqual({ applied: 1, server_seq: 1 });
    expect(
      all(`SELECT topic FROM events WHERE type = 'conversation.deleted' ORDER BY topic`).map(
        e => e.topic,
      ),
    ).toEqual(["conversation/g1", "user/a-2/feed", "user/m/feed", "user/owner/feed"]);
  });

  test("owes the release of the group's avatar under the vanish's key", () => {
    committed(VECTORS["delete g1"]);

    // MUTATION: the deletion not owing it — a group deleted with its owner
    // keeps its public avatar pinned for good.
    const job = one(
      `SELECT change_key, part, topic, event_type, data FROM fanout_owed WHERE kind = 'job'`,
    );
    expect(job).toMatchObject({
      change_key: "account.vanish:vk",
      part: "conversation:g1",
      topic: "job",
      event_type: "storage.unpin-superseded",
    });
    expect(JSON.parse(String(job?.data))).toEqual({ owner: "conversation:g1" });
  });

  test("a hand-over owes no release", () => {
    committed(VECTORS["hand g1 to a-2"]);

    expect(all(`SELECT * FROM fanout_owed WHERE kind = 'job'`)).toEqual([]);
  });

  test("a group handed over meanwhile is never deleted", () => {
    db.exec(`UPDATE conversations SET created_by = 'a-2' WHERE conversation_id = 'g1'`);

    committed(VECTORS["delete g1"]);

    // MUTATION: the delete unguarded — the new owner's group erased by the
    // vanish of the one who handed it over.
    expect(one(`SELECT status FROM conversations WHERE conversation_id = 'g1'`)?.status).toBe(
      "ACTIVE",
    );
    expect(all(`SELECT user_id FROM conversation_participants WHERE left_at IS NULL`)).toHaveLength(
      3,
    );
    nothingWritten();
  });
});

/**
 * A whole-group change tells members, never requesters.
 * The audience is read before the commit (GroupAudienceFor, its one
 * read executed here over every row state); a requester was never admitted and
 * learns nothing of the group — not the new owner, not that it was deleted. A
 * requester whose group is deleted hears only that its request is over, on its
 * own feed, as a withdrawal tells it.
 */
describe("the requesters of a vanishing owner's group", () => {
  const AUDIENCE = VECTORS["the audience of g1"][0];
  const audience = () =>
    (db.prepare(AUDIENCE.sql).all(...((AUDIENCE.args ?? []) as never[])) as Rows)
      .map(r => r.user_id)
      .sort();
  beforeEach(() => {
    db.exec(`INSERT INTO conversation_participants
               (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, requested_by, invited_by,
                left_at, server_seq)
             VALUES ('g1:req', 'g1', 'req', 'MEMBER', 't', 'PENDING', 'req', NULL, NULL, 0),
                    ('g1:declined', 'g1', 'declined', 'MEMBER', 't', 'DECLINED', 'declined', NULL, 'old', 0),
                    ('g1:gone', 'g1', 'gone', 'MEMBER', 't', 'PENDING', 'gone', NULL, 'old', 0),
                    -- withdrawn before the delete, at the very instant the delete names
                    ('g1:same', 'g1', 'same', 'MEMBER', 't', 'PENDING', 'same', NULL, '2026-10-23T12:00:00.000Z', 0),
                    ('g1:inv', 'g1', 'inv', 'MEMBER', 't', 'PENDING', NULL, 'owner', NULL, 0);`);
  });

  test("the audience is every current participant, a pending invitee included, never a requester", () => {
    // MUTATION: `left_at IS NULL` alone (ConversationParticipantUserIDsStrict) —
    // `req` is told the group's new owner, or that it was deleted.
    expect(audience()).toEqual(["a-2", "inv", "m", "owner"]);
  });

  test("a deleted group's open request ends on its requester's feed alone, as a withdrawal", () => {
    committed(VECTORS["delete g1"]);

    const ends = all(
      `SELECT topic, type, data FROM events WHERE type = 'participant.removed-self' ORDER BY topic`,
    );
    // MUTATION: OweRequestEndsOfDelete dropped — the requester's device holds a
    // pending request for a group that is gone, for good.
    // MUTATION: its condition without JoinRequestRowSQL — every member is told
    // it was removed; without the commit's seq — `same`, whose request was
    // withdrawn before the delete at the instant it names, is told again.
    expect(ends.map(e => [e.topic, e.type])).toEqual([
      ["user/req/feed", "participant.removed-self"],
    ]);
    expect(json(ends[0].data)).toMatchObject({
      conversation_id: "g1",
      user_id: "req",
      left_at: "2026-10-23T12:00:00.000Z",
      server_seq: 1,
    });
    // Nothing else of the group reaches it: no `conversation.deleted`, nothing
    // on any admins' topic.
    expect(all(`SELECT type FROM events WHERE topic = 'user/req/feed'`)).toEqual([
      { type: "participant.removed-self" },
    ]);
    expect(all(`SELECT * FROM fanout_owed WHERE topic LIKE 'group/%'`)).toEqual([]);
    expect(one(`SELECT part FROM fanout_owed WHERE topic = 'user/req/feed'`)).toEqual({
      part: "request-end/g1",
    });
  });

  test("a hand-over tells a requester nothing", () => {
    committed(VECTORS["hand g1 to a-2"]);

    expect(all(`SELECT * FROM events WHERE topic = 'user/req/feed'`)).toEqual([]);
    expect(all(`SELECT * FROM fanout_owed WHERE topic LIKE 'group/%'`)).toEqual([]);
  });

  test("a group handed over meanwhile ends no request", () => {
    db.exec(`UPDATE conversations SET created_by = 'a-2' WHERE conversation_id = 'g1'`);

    committed(VECTORS["delete g1"]);

    expect(all(`SELECT left_at FROM conversation_participants WHERE user_id = 'req'`)).toEqual([
      { left_at: null },
    ]);
    nothingWritten();
  });
});
