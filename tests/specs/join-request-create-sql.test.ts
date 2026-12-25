/**
 * join-request.create's commit, EXECUTED.
 *
 * The exact statements serverless/join-request-create commits — written to
 * tests/vectors/join-request-create-ops.json by its vectors_test.go, which
 * fails when the code stops producing them — run against a real SQLite with
 * db/schema.server.sql, a commit failing as the host fails it: whole.
 *
 * What each case holds is the rule: a request is written PENDING at the
 * conversation's seq — fresh, asked again, a former member's, an invitation
 * answered by asking — and announced on the group's ADMINS' topic alone (a
 * pending request is admins-only data: never on the conversation's
 * topic, which every member syncs), with the push trigger owed; a current
 * member's request touches nothing and announces nothing; a participant_id
 * another row holds fails the write; sent twice, it commits once.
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
      readFileSync(join(ROOT, "tests", "vectors", "join-request-create-ops.json"), "utf8"),
    ) as { name: string; ops: Op[] }[]
  ).map(v => [v.name, v.ops]),
);

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, status, is_public)
           VALUES ('g1', 'GROUP', 'admin-1', 't', 't', 'ACTIVE', 1);
           INSERT INTO users (user_id, created_at, updated_at)
           VALUES ('admin-1', 't', 't'), ('admin-2', 't', 't'), ('M', 't', 't'),
                  ('user-2', 't', 't'), ('GONE', 't', 't');
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
           VALUES ('g1:admin-1', 'g1', 'admin-1', 'OWNER', 't', 'ACCEPTED'),
                  ('g1:admin-2', 'g1', 'admin-2', 'ADMIN', 't', 'ACCEPTED'),
                  ('g1:M', 'g1', 'M', 'MEMBER', 't', 'ACCEPTED');
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status)
           VALUES ('g1:GONE', 'g1', 'GONE', 'ADMIN', 't', 't', 'ACCEPTED');`);
});
afterEach(() => db.close());

type Rows = Record<string, unknown>[];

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
  if ("failedAt" in r) throw new Error(`statement ${r.failedAt} failed`);
  return r;
};
const all = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...(args as never[])) as Rows;
const one = (sql: string, ...args: unknown[]) => all(sql, ...args)[0];
const json = (v: unknown) => JSON.parse(String(v)) as Record<string, unknown>;
const OPS = VECTORS["user-2 asks"];
const requester = () =>
  one(`SELECT participant_id, role, acceptance_status, left_at, invited_by, requested_by, server_seq, ever_member
       FROM conversation_participants WHERE conversation_id = 'g1' AND user_id = 'user-2'`);
const nothingAnnounced = () => {
  expect(all(`SELECT * FROM event_seq`)).toEqual([]);
  expect(all(`SELECT * FROM events`)).toEqual([]);
  expect(all(`SELECT * FROM fanout_owed`)).toEqual([]);
};

describe("a join request", () => {
  test("is written PENDING at the conversation's seq, announced as written on the admins' topic alone, and the push owed", () => {
    db.exec(`INSERT INTO event_seq (topic, next_seq) VALUES ('conversation/g1', 3)`);

    committed(OPS);

    expect(requester()).toEqual({
      // The server's id for (conversation, user), never the client's.
      participant_id: "g1:user-2",
      role: "MEMBER",
      acceptance_status: "PENDING",
      left_at: null,
      invited_by: null,
      requested_by: "user-2",
      server_seq: 4,
      ever_member: 0,
    });
    // The row's version is the conversation's seq, allocated by the commit; the
    // conversation's topic carries no event at it.
    expect(one(`SELECT next_seq FROM event_seq WHERE topic = 'conversation/g1'`)?.next_seq).toBe(4);
    expect(all(`SELECT * FROM events WHERE topic = 'conversation/g1'`)).toEqual([]);
    const ev = all(`SELECT seq, type, data FROM events WHERE topic = 'group/g1/admins'`);
    expect(ev.map(e => [e.seq, e.type])).toEqual([[1, "join-request.created"]]);
    const data = json(ev[0].data);
    expect(data).toMatchObject({
      user_id: "user-2",
      acceptance_status: "PENDING",
      requested_by: "user-2",
      // The conversation's axis, whichever topic carries the row.
      server_seq: 4,
    });
    // No profile rides an event: a name reaches a device as a pulled, encrypted blob.
    expect(data.user_profiles).toBeUndefined();
    expect(json(one(`SELECT answer FROM idempotency_log`)?.answer)).toEqual({
      result: { admin_user_ids: ["admin-1", "owner-1"], request_id: "g1:user-2", server_seq: 4 },
    });

    // No event on the conversation's topic, so no wake of it.
    expect(all(`SELECT * FROM fanout_owed WHERE part = '#home'`)).toEqual([]);
    const owed = all(`SELECT topic, kind, event_type, data FROM fanout_owed ORDER BY kind, topic`);
    // The admins' topic (its copy appended in the commit, the row left is the
    // wake sent after it) and the push trigger — never an inbox of the admins
    // of this moment, never a member.
    expect(owed.map(o => `${o.kind}|${o.topic}|${o.event_type}|${o.data}`)).toEqual([
      expect.stringMatching(/^publish\|requests:join\|join-request\.created\|/),
      "wake|group/g1/admins|join-request.created|",
    ]);
    expect(all(`SELECT * FROM events WHERE topic LIKE 'user/%'`)).toEqual([]);
    // The trigger as join-request-push-handler parses it: the wake's type and ids.
    expect(json(owed[0].data)).toMatchObject({
      kind: "event",
      topic: "requests:join",
      data: {
        type: "join-request.created",
        ids: {
          conversation_id: "g1",
          user_id: "user-2",
          participant_id: "g1:user-2",
          requested_at: "2026-10-06T10:00:00.000Z",
        },
      },
    });
    // The wake carries the conversation's seq this commit
    // allocated — the server fact the handler keys its one push per admin on.
    expect((json(owed[0].data).data as Record<string, unknown>).seq).toBe(
      one(
        `SELECT server_seq FROM conversation_participants WHERE conversation_id = 'g1' AND user_id = 'user-2'`,
      )?.server_seq,
    );
  });

  test("by a former member asks again: PENDING, no role kept, and that they were a member remembered", () => {
    db.exec(`INSERT INTO conversation_participants
               (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status, server_seq)
             VALUES ('p-2', 'g1', 'user-2', 'ADMIN', 'old', 'left', 'ACCEPTED', 1)`);

    committed(OPS);

    expect(requester()).toMatchObject({
      role: "MEMBER",
      acceptance_status: "PENDING",
      left_at: null,
      requested_by: "user-2",
      server_seq: 1,
      ever_member: 1,
    });
  });

  test("rides one topic whoever the admins are — none of their own inboxes, a pending admin's neither", () => {
    db.exec(`INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
             VALUES ('g1:PA', 'g1', 'PA', 'ADMIN', 't', 'PENDING')`);

    committed(OPS);

    // Who reads the admins' topic is judged at each read (owner or accepted
    // admin, sync-deltas): the commit names no person.
    expect(all(`SELECT topic FROM events ORDER BY topic`).map(r => r.topic)).toEqual([
      "group/g1/admins",
    ]);
  });

  test("by the group's owner by created_by, removed earlier, is OWNER again", () => {
    db.exec(`UPDATE conversations SET created_by = 'user-2' WHERE conversation_id = 'g1'`);
    db.exec(`INSERT INTO conversation_participants
               (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status, server_seq)
             VALUES ('p-2', 'g1', 'user-2', 'OWNER', 'old', 'left', 'ACCEPTED', 1)`);

    committed(OPS);

    expect(requester()).toMatchObject({
      role: "OWNER",
      acceptance_status: "PENDING",
      left_at: null,
    });
  });

  test("by a former OWNER whom created_by no longer names, is a MEMBER", () => {
    db.exec(`INSERT INTO conversation_participants
               (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status, server_seq)
             VALUES ('p-2', 'g1', 'user-2', 'OWNER', 'old', 'left', 'ACCEPTED', 1)`);

    committed(OPS);

    expect(requester()).toMatchObject({
      role: "MEMBER",
      acceptance_status: "PENDING",
      left_at: null,
    });
  });

  test("over an invitation is a request now, never both", () => {
    // MUTATION: the open-request term on PENDING alone — an invitee who asks is told a request
    // waits.
    db.exec(`INSERT INTO conversation_participants
               (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, invited_by)
             VALUES ('g1:user-2', 'g1', 'user-2', 'MEMBER', 't', 'PENDING', 'admin-1')`);

    committed(OPS);

    // The row of the caller's in this group is the one asked again: its id stays.
    expect(requester()).toMatchObject({
      participant_id: "g1:user-2",
      invited_by: null,
      requested_by: "user-2",
      server_seq: 1,
    });
  });

  test("over the requester's own open request touches nothing, announces nothing, owes no push, and still names the admins", () => {
    db.exec(`INSERT INTO conversation_participants
               (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, requested_by, server_seq)
             VALUES ('g1:user-2', 'g1', 'user-2', 'MEMBER', 't', 'PENDING', 'user-2', 2)`);
    const before = requester();

    committed(OPS);

    // MUTATION: the open-request term dropped — the row is stamped again, and every admin
    // is told and pushed once more for a request that was already waiting.
    expect(requester()).toEqual(before);
    const rec = one(`SELECT applied, server_seq, answer FROM idempotency_log`);
    expect(rec).toMatchObject({ applied: 0, server_seq: null });
    expect(json(rec?.answer)).toEqual({
      result: {
        request_id: "g1:user-2",
        already_pending: true,
        admin_user_ids: ["admin-1", "owner-1"],
      },
    });
    nothingAnnounced();
  });

  test("asked twice with no close between: one event, one push, the second answered already_pending", () => {
    committed(OPS);
    const seqAfterFirst = one(`SELECT next_seq FROM event_seq WHERE topic = 'conversation/g1'`);

    committed(VECTORS["user-2 asks again"]);

    expect(all(`SELECT type FROM events`).map(e => e.type)).toEqual(["join-request.created"]);
    expect(all(`SELECT kind FROM fanout_owed ORDER BY kind`).map(o => o.kind)).toEqual([
      "publish",
      "wake",
    ]);
    expect(one(`SELECT next_seq FROM event_seq WHERE topic = 'conversation/g1'`)).toEqual(
      seqAfterFirst,
    );
    const answers = all(`SELECT answer FROM idempotency_log ORDER BY rowid`).map(
      r => json(r.answer).result as Record<string, unknown>,
    );
    expect(answers[1]).toMatchObject({ already_pending: true });
  });

  test("after a withdrawal is a request of its own", () => {
    db.exec(`INSERT INTO conversation_participants
               (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status, requested_by, server_seq)
             VALUES ('g1:user-2', 'g1', 'user-2', 'MEMBER', 't', 'left', 'PENDING', 'user-2', 2)`);

    committed(OPS);

    // MUTATION: the term without left_at — a person who withdrew can never ask again.
    expect(requester()).toMatchObject({ acceptance_status: "PENDING", left_at: null });
    expect(all(`SELECT type FROM events`).map(e => e.type)).toEqual(["join-request.created"]);
  });

  test("after a decline is a request of its own", () => {
    db.exec(`INSERT INTO conversation_participants
               (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status, requested_by, server_seq)
             VALUES ('g1:user-2', 'g1', 'user-2', 'MEMBER', 't', 'declined', 'DECLINED', 'user-2', 2)`);

    committed(OPS);

    // MUTATION: the term on requested_by alone — a declined person is told a request waits.
    expect(requester()).toMatchObject({ acceptance_status: "PENDING", left_at: null });
    expect(all(`SELECT type FROM events`).map(e => e.type)).toEqual(["join-request.created"]);
  });

  test("by a current member touches nothing and announces nothing, and is answered apart", () => {
    db.exec(`INSERT INTO conversation_participants
               (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, server_seq)
             VALUES ('p-2', 'g1', 'user-2', 'ADMIN', 't', 'ACCEPTED', 2)`);
    const before = requester();

    committed(OPS);

    expect(requester()).toEqual(before);
    const rec = one(`SELECT applied, server_seq, answer FROM idempotency_log`);
    expect(rec).toMatchObject({ applied: 0, server_seq: null });
    expect(json(rec?.answer)).toEqual({
      result: {
        request_id: "g1:user-2",
        already_member: true,
        admin_user_ids: ["admin-1", "owner-1"],
      },
    });
    nothingAnnounced();
  });

  test("whose participant_id another row holds fails at the change, never at its record, and writes nothing", () => {
    // Only a row written before the id was derived can hold it.
    db.exec(`INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
             VALUES ('g1:user-2', 'g1', 'M2', 'MEMBER', 't', 'PENDING')`);

    const r = run(OPS);

    const record = OPS.findIndex(o => o.sql.includes("INSERT INTO idempotency_log"));
    expect("failedAt" in r && r.constraint).toBe(true);
    expect("failedAt" in r && r.failedAt).toBe(record + 1);
    expect(requester()).toBeUndefined();
    expect(all(`SELECT * FROM idempotency_log`)).toEqual([]);
    nothingAnnounced();
  });

  test("sent again over the first, fails whole at its record", () => {
    committed(OPS);

    const again = run(OPS);

    expect("failedAt" in again && again.constraint).toBe(true);
    // The admins' topic's event, once — owed with the push trigger, once.
    expect(all(`SELECT * FROM events`)).toHaveLength(1);
    expect(all(`SELECT * FROM fanout_owed`)).toHaveLength(2);
  });
});

// The group's ban list closes the group to a requester. (The read of the admins' personal blocks is gone: a block is a person's.)
describe("the group's ban of a requester", () => {
  const READ = VECTORS["group's ban of user-2"][0];
  const ban = (conversation: string, user: string) =>
    db.prepare(`INSERT INTO group_bans VALUES (?, ?, 'admin-1', 1, 1)`).run(conversation, user);
  const banned = () => all(READ.sql, ...(READ.args as never[])).length > 0;

  test("asks about the group (a room's parent) and the requester; no ban: not banned", () => {
    expect(READ.args).toEqual(["g1", "g1", "user-2"]);
    expect(banned()).toBe(false);
  });

  test("a ban of the requester in the group closes it", () => {
    ban("g1", "user-2");
    expect(banned()).toBe(true);
  });

  test("a ban of another person, or in another group, does not", () => {
    ban("g1", "M");
    ban("g2", "user-2");
    expect(banned()).toBe(false);
  });

  test("a personal block by an admin is not the server's to read: it is the admin's own record", () => {
    // MUTATION: the person-block table restored — the ban could be read from a pair at rest.
    expect(db.prepare(`SELECT name FROM sqlite_master WHERE name = 'user_blocks'`).all()).toEqual(
      [],
    );
    expect(banned()).toBe(false);
  });

  test("a ban that lands between the read and the commit refuses the request, neutrally, and writes nothing", () => {
    ban("g1", "user-2");

    committed(OPS);

    expect(requester()).toBeUndefined();
    expect(one(`SELECT applied FROM idempotency_log`)?.applied).toBe(0);
    const answer = json(one(`SELECT answer FROM idempotency_log`)?.answer);
    expect(answer).toEqual({
      result: null,
      error: {
        code: "AUTH_FORBIDDEN",
        message: "this group is not accepting a request from you",
        retryable: false,
        details: { reason: "join_request_not_accepted" },
      },
    });
    expect(all(`SELECT * FROM events`)).toEqual([]);
    expect(all(`SELECT * FROM fanout_owed`)).toEqual([]);
  });

  test("a member asking again, banned or not, is still answered as a member when no ban stands", () => {
    db.exec(`INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
             VALUES ('g1:user-2', 'g1', 'user-2', 'MEMBER', 't', 'ACCEPTED')`);

    committed(OPS);

    expect(json(one(`SELECT answer FROM idempotency_log`)?.answer)).toEqual({
      result: {
        admin_user_ids: ["admin-1", "owner-1"],
        already_member: true,
        request_id: "g1:user-2",
      },
    });
  });
});

// A request is taken only by a live, public GROUP, judged in the commit.
describe("a group no longer open to requests", () => {
  test.each([
    ["made private", `UPDATE conversations SET is_public = 0 WHERE conversation_id = 'g1'`],
    ["deleted", `UPDATE conversations SET status = 'DELETED' WHERE conversation_id = 'g1'`],
    [
      "a direct chat",
      `UPDATE conversations SET conversation_type = 'DIRECT' WHERE conversation_id = 'g1'`,
    ],
  ])("%s before the commit takes no request, refused not_accepting_requests", (_, change) => {
    db.exec(change);

    committed(OPS);

    expect(requester()).toBeUndefined();
    expect(all(`SELECT * FROM fanout_owed`)).toEqual([]);
    const rec = one(`SELECT applied, answer FROM idempotency_log`) as {
      applied: number;
      answer: string;
    };
    expect(rec.applied).toBe(0);
    expect(json(rec.answer)).toMatchObject({
      error: { code: "AUTH_FORBIDDEN", details: { reason: "not_accepting_requests" } },
    });
  });
});
