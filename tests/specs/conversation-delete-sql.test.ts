/**
 * conversation.delete's commit, EXECUTED.
 *
 * The exact statements serverless/conversation-delete commits — written to
 * tests/vectors/conversation-delete-ops.json by its vectors_test.go, which fails
 * when the code stops producing them — run against a real SQLite with
 * db/schema.server.sql. What each case holds is the rule: a delete ends the
 * conversation for everyone in it — and a group's rooms with it, by statements
 * over the rooms as the commit finds them — in one commit with its event, every
 * member's copy (named before the commit, which empties the audience) and its
 * record. Only a group is deleted here: a DM has no server row
 * (its delete is `dm.close`, a deposit).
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
    JSON.parse(
      readFileSync(join(ROOT, "tests", "vectors", "conversation-delete-ops.json"), "utf8"),
    ) as {
      name: string;
      ops: Op[];
    }[]
  ).map(v => [v.name, v.ops]),
);

let db: DatabaseSync;
type Rows = Record<string, unknown>[];

/** One commit, as the host runs it: every statement in one transaction, rolled
 *  back whole when one fails — and then the index of the one that failed, and
 *  whether it broke a constraint (Orama's CONSTRAINT_VIOLATION). */
function run(
  ops: Op[],
): { reads: Rows[]; affected: number[] } | { failedAt: number; constraint: boolean } {
  const reads: Rows[] = [];
  const affected: number[] = [];
  db.exec("BEGIN");
  for (const [i, op] of ops.entries()) {
    try {
      const st = db.prepare(op.sql);
      const args = (op.args ?? []) as never[];
      if (op.kind === "query") reads.push(st.all(...args) as Rows);
      else affected.push(Number(st.run(...args).changes));
    } catch (e) {
      db.exec("ROLLBACK");
      return { failedAt: i, constraint: /constraint failed/.test(String(e)) };
    }
  }
  db.exec("COMMIT");
  return { reads, affected };
}

const committed = (ops: Op[]) => {
  const r = run(ops);
  if ("failedAt" in r) throw new Error(`statement ${r.failedAt} failed: ${ops[r.failedAt].sql}`);
  return r;
};
const all = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...(args as never[])) as Rows;
const one = (sql: string, ...args: unknown[]) => all(sql, ...args)[0];
const indexOf = (ops: Op[], fragment: string) => ops.findIndex(o => o.sql.includes(fragment));
const json = (v: unknown) => JSON.parse(String(v)) as Record<string, unknown>;
// The feeds the commit appended a copy to (in the commit,
// each at its feed's seq; its owed row left as the feed's wake).
const owedTopics = (type?: string) =>
  all(
    `SELECT topic FROM events WHERE topic LIKE 'user/%' ${type ? "AND type = ?" : ""} ORDER BY topic`,
    ...(type ? [type] : []),
  ).map(r => r.topic);

afterEach(() => db.close());

const GROUP = VECTORS["user-1 deletes conv-1"];

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, slug, status)
           VALUES ('conv-1', 'GROUP', 'user-1', 't', 't', 'the-group', 'ACTIVE'),
                  ('room-1', 'CHANNEL', 'user-1', 't', 't', NULL, 'ACTIVE'),
                  ('room-2', 'CHANNEL', 'user-1', 't', 't', NULL, 'ACTIVE'),
                  ('other', 'GROUP', 'user-9', 't', 't', 'other-group', 'ACTIVE');
           INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
           VALUES ('r1', 'room-1', 'conv-1', 'one', 'user-1', 't'), ('r2', 'room-2', 'conv-1', 'two', 'user-1', 't');
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, ghost_trail_exempt)
           VALUES ('c:1', 'conv-1', 'user-1', 'OWNER', 't', 0), ('c:2', 'conv-1', 'user-2', 'MEMBER', 't', 1),
                  ('r1:1', 'room-1', 'user-1', 'MEMBER', 't', 0), ('r1:2', 'room-1', 'user-2', 'MEMBER', 't', 1),
                  ('r2:2', 'room-2', 'user-2', 'MEMBER', 't', 0),
                  ('o:2', 'other', 'user-2', 'MEMBER', 't', 1);
           INSERT INTO conversation_privacy_exceptions (conversation_id, user_id, ghost_trail_exempt, updated_at)
           VALUES ('conv-1', 'user-2', 1, 't'), ('room-1', 'user-2', 1, 't'), ('other', 'user-2', 1, 't');
           INSERT INTO group_blocks (user_id, conversation_id, blocked_at, server_seq)
           VALUES ('user-3', 'conv-1', 't', 1);
           INSERT INTO state_decisions (topic, kind, entity, field, user_id, device, server_seq)
           VALUES ('user/user-3/blocks', 'block-group', 'conv-1', '', 'user-3', 'dev', 1),
                  ('user/user-3/blocks', 'block-group', 'other', '', 'user-3', 'dev', 2);`);
});

const status = (conv: string) =>
  one(`SELECT status, deleted_at, slug FROM conversations WHERE conversation_id = ?`, conv);
const current = () =>
  all(
    `SELECT conversation_id, user_id FROM conversation_participants WHERE left_at IS NULL ORDER BY 1, 2`,
  );

describe("a group's delete", () => {
  test("ends the group and every room of it, for everyone in them, in one commit", () => {
    committed(GROUP);

    for (const c of ["conv-1", "room-1", "room-2"])
      expect(status(c)).toEqual({
        status: "DELETED",
        deleted_at: "2026-09-16T10:00:00.000Z",
        slug: null,
      });
    expect(status("other")).toEqual({ status: "ACTIVE", deleted_at: null, slug: "other-group" });
    expect(current()).toEqual([{ conversation_id: "other", user_id: "user-2" }]);
    // The group's rows carry the seq the delete is announced at.
    expect(
      all(`SELECT server_seq FROM conversation_participants WHERE conversation_id = 'conv-1'`),
    ).toEqual([{ server_seq: 1 }, { server_seq: 1 }]);
    expect(
      all(`SELECT conversation_id FROM conversation_privacy_exceptions ORDER BY 1`).map(
        r => r.conversation_id,
      ),
    ).toEqual(["other"]);
    expect(
      all(`SELECT conversation_id FROM conversation_participants WHERE ghost_trail_exempt = 1`),
    ).toEqual([{ conversation_id: "other" }]);
    expect(all(`SELECT * FROM group_rooms`)).toEqual([]);
    expect(all(`SELECT * FROM group_blocks`)).toEqual([]);
    // The memory of who decided the group's block goes with it; another group's stays.
    expect(all(`SELECT entity FROM state_decisions WHERE kind = 'block-group'`)).toEqual([
      { entity: "other" },
    ]);
  });

  test("its event at its seq and a copy to every member named before the commit", () => {
    committed(GROUP);

    const ev = all(`SELECT topic, seq, type, data FROM events WHERE topic LIKE 'conversation/%'`);
    expect(ev.map(e => [e.topic, e.seq, e.type])).toEqual([
      ["conversation/conv-1", 1, "conversation.deleted"],
    ]);
    expect(json(ev[0].data)).toMatchObject({ conversation_id: "conv-1", user_id: "user-1" });
    expect(owedTopics("conversation.deleted")).toEqual(["user/user-1/feed", "user/user-2/feed"]);
    expect(all(`SELECT topic, kind FROM fanout_owed ORDER BY topic`)).toEqual([
      { topic: "conversation/conv-1", kind: "wake" },
      // The group's avatar release, a job the sweep runs.
      { topic: "job", kind: "job" },
      { topic: "user/user-1/feed", kind: "wake" },
      { topic: "user/user-2/feed", kind: "wake" },
    ]);
    // The commit owes the conversation's own topic its wake, sent by the same drain.
    expect(
      one(`SELECT part, topic, kind, event_type, data FROM fanout_owed WHERE part = '#home'`),
    ).toEqual({
      part: "#home",
      topic: "conversation/conv-1",
      kind: "wake",
      event_type: "conversation.deleted",
      data: "",
    });
    expect(one(`SELECT applied, server_seq FROM idempotency_log`)).toEqual({
      applied: 1,
      server_seq: 1,
    });
  });

  test("owes the release of the group's avatar, naming the group and no file", () => {
    committed(GROUP);

    // MUTATION: the release not owed in the delete's commit — the avatar of
    // a deleted group stays pinned and fetchable for good.
    const job = one(`SELECT part, kind, event_type, data FROM fanout_owed WHERE kind = 'job'`);
    expect(job).toMatchObject({
      part: "conversation:conv-1",
      event_type: "storage.unpin-superseded",
    });
    expect(json(job?.data)).toEqual({ owner: "conversation:conv-1" });
  });

  test("a group handed to another since the gate read it is not deleted", () => {
    db.exec(`UPDATE conversations SET created_by = 'user-2' WHERE conversation_id = 'conv-1'`);

    committed(GROUP);

    // MUTATION: the delete unguarded — the new owner's group erased from
    // every device by the one who handed it over.
    expect(status("conv-1")).toEqual({ status: "ACTIVE", deleted_at: null, slug: "the-group" });
    expect(current().filter(r => r.conversation_id === "conv-1")).toHaveLength(2);
    expect(all(`SELECT * FROM events`)).toEqual([]);
    expect(all(`SELECT * FROM fanout_owed`)).toEqual([]);
    expect(json(one(`SELECT applied, answer FROM idempotency_log`)?.answer)).toMatchObject({
      error: { code: "AUTH_FORBIDDEN", details: { reason: "not_owner" } },
    });
  });

  test("sent again over itself, fails whole at its record", () => {
    committed(GROUP);

    expect(run(GROUP)).toEqual({
      failedAt: indexOf(GROUP, "INSERT INTO idempotency_log"),
      constraint: true,
    });
    expect(all(`SELECT * FROM events`)).toHaveLength(3);
  });
});

describe("no DM rule rides the delete", () => {
  test("no statement of the commit names a DM or a person's block", () => {
    // MUTATION: the DIRECT branch brought back — a delete for a conversation
    // kind the server no longer holds.
    for (const op of GROUP) {
      expect({ sql: op.sql, dm: /DIRECT|user_blocks/.test(op.sql) }).toEqual({
        sql: op.sql,
        dm: false,
      });
    }
  });
});

// A group's join requester is told nothing of the group, only that its request
// is over: not in the audience the delete
// names before its commit (GroupAudienceFor, executed in group-change-sql), and
// its own request ended on its own feed, as a withdrawal tells it.
describe("a deleted group's join requests", () => {
  beforeEach(() => {
    db.exec(`INSERT INTO conversation_participants
               (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, requested_by, left_at)
             VALUES ('c:req', 'conv-1', 'req', 'MEMBER', 't', 'PENDING', 'req', NULL),
                    ('c:old', 'conv-1', 'old', 'MEMBER', 't', 'DECLINED', 'old', 'before'),
                    ('o:req', 'other', 'req', 'MEMBER', 't', 'PENDING', 'req', NULL);`);
  });

  test("the open request ends on its requester's feed alone, at the delete's seq", () => {
    committed(GROUP);

    // MUTATION: the ends not owed — the requester's device holds a pending
    // request for a group that is gone, for good.
    expect(owedTopics("participant.removed-self")).toEqual(["user/req/feed"]);
    const end = json(one(`SELECT data FROM events WHERE topic = 'user/req/feed'`)?.data);
    expect(end).toMatchObject({
      conversation_id: "conv-1",
      user_id: "req",
      left_at: "2026-09-16T10:00:00.000Z",
      server_seq: 1,
    });
    // The requester hears nothing else: no `conversation.deleted`, nobody who
    // deleted it; the members' copies are the members'.
    expect(all(`SELECT type FROM events WHERE topic = 'user/req/feed'`)).toEqual([
      { type: "participant.removed-self" },
    ]);
    expect(owedTopics("conversation.deleted")).toEqual(["user/user-1/feed", "user/user-2/feed"]);
    // Another group's request of the same requester stands.
    expect(
      one(`SELECT left_at FROM conversation_participants WHERE participant_id = 'o:req'`),
    ).toEqual({ left_at: null });
  });
});

// A deleted group's avatars are charged to nobody from the
// delete's commit (the release job it owes unpins them); another group's stay.
describe("A delete's group avatar charge", () => {
  test("released in the commit, the group's alone", () => {
    db.exec(`INSERT INTO avatar_files (cid, owner, size_bytes, charged_to)
             VALUES ('cid-a', 'conversation:conv-1', 1000, 'user-1'),
                    ('cid-b', 'conversation:other', 1000, 'user-9')`);

    committed(GROUP);

    expect(all(`SELECT cid, charged_to FROM avatar_files ORDER BY cid`)).toEqual([
      { cid: "cid-a", charged_to: null },
      { cid: "cid-b", charged_to: "user-9" },
    ]);
  });
});
