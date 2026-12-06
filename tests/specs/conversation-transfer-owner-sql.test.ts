/**
 * conversation.transfer-owner's commit, EXECUTED.
 *
 * The exact statements serverless/conversation-transfer-owner commits — written
 * to tests/vectors/conversation-transfer-owner-ops.json by its vectors_test.go,
 * which fails when the code stops producing them — run against a real SQLite
 * with db/schema.server.sql. What each case holds is the rule: the group moves
 * to its successor and the old owner leaves it and every room of it in one
 * commit, each copy at the conversation's seq, only while the caller still owns
 * it; refused, the hand-over's own statements — which take no condition — change
 * nothing either.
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
      readFileSync(join(ROOT, "tests", "vectors", "conversation-transfer-owner-ops.json"), "utf8"),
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

// Every hand-over carries its link: the owner drops itself and crowns the successor.
const HAND = VECTORS["user-1 hands conv-1 to user-2"];
const SIGNED = HAND;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
           VALUES ('conv-1', 'GROUP', 'user-1', 't', 't'), ('room-1', 'CHANNEL', 'user-1', 't', 't');
           INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
           VALUES ('r1', 'room-1', 'conv-1', 'one', 'user-1', 't');
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
           VALUES ('c:1', 'conv-1', 'user-1', 'OWNER', 't', 'ACCEPTED'), ('c:2', 'conv-1', 'user-2', 'ADMIN', 't', 'ACCEPTED'),
                  ('c:3', 'conv-1', 'user-3', 'MEMBER', 't', 'ACCEPTED'),
                  ('r:1', 'room-1', 'user-1', 'MEMBER', 't', 'ACCEPTED'), ('r:2', 'room-1', 'user-2', 'MEMBER', 't', 'ACCEPTED');
           INSERT INTO conversation_privacy_exceptions (conversation_id, user_id, ghost_trail_exempt, updated_at)
           VALUES ('conv-1', 'user-1', 1, 't'), ('conv-1', 'user-2', 1, 't'), ('room-1', 'user-1', 1, 't');`);
});

const members = () =>
  all(`SELECT conversation_id, user_id, role, left_at, server_seq FROM conversation_participants
       ORDER BY conversation_id, user_id`);

describe("a hand-over", () => {
  test("moves the group, takes the old owner out of it and its rooms, at the conversation's seq", () => {
    committed(HAND);

    expect(
      one(`SELECT created_by FROM conversations WHERE conversation_id = 'conv-1'`)?.created_by,
    ).toBe("user-2");
    expect(members()).toEqual([
      {
        conversation_id: "conv-1",
        user_id: "user-1",
        role: "MEMBER",
        left_at: expect.any(String),
        server_seq: 1,
      },
      { conversation_id: "conv-1", user_id: "user-2", role: "OWNER", left_at: null, server_seq: 1 },
      {
        conversation_id: "conv-1",
        user_id: "user-3",
        role: "MEMBER",
        left_at: null,
        server_seq: null,
      },
      {
        conversation_id: "room-1",
        user_id: "user-1",
        role: "MEMBER",
        left_at: expect.any(String),
        server_seq: 1,
      },
      {
        conversation_id: "room-1",
        user_id: "user-2",
        role: "MEMBER",
        left_at: null,
        server_seq: null,
      },
    ]);
    expect(
      all(`SELECT conversation_id, user_id FROM conversation_privacy_exceptions ORDER BY 1, 2`),
    ).toEqual([{ conversation_id: "conv-1", user_id: "user-2" }]);
    const ev = all(
      `SELECT topic, seq, type, data FROM events WHERE topic LIKE 'conversation/%' ORDER BY topic`,
    );
    expect(ev.map(e => [e.topic, e.seq, e.type])).toEqual([
      ["conversation/conv-1", 1, "conversation.owner-changed"],
      ["conversation/room-1", 1, "participant.removed"],
    ]);
    expect(json(ev[0].data)).toMatchObject({
      new_owner_user_id: "user-2",
      old_owner_user_id: "user-1",
      server_seq: 1,
    });
    const feeds =
      all(`SELECT topic, seq, data FROM events WHERE type = 'conversation.owner-changed' AND topic LIKE 'user/%'
                       ORDER BY topic`);
    // Everyone read before the commit — the old owner among them.
    expect(feeds.map(f => f.topic)).toEqual([
      "user/user-1/feed",
      "user/user-2/feed",
      "user/user-3/feed",
    ]);
    for (const f of feeds) expect([f.seq, json(f.data).server_seq]).toEqual([1, 1]);
    expect(owedTopics("participant.removed-self")).toEqual(["user/user-1/feed"]);
    // The old owner's departure copy follows its hand-over copy and the chain's
    // move on its feed.
    expect(
      one(
        `SELECT seq FROM events WHERE topic = 'user/user-1/feed' AND type = 'participant.removed-self'`,
      ),
    ).toEqual({
      seq: 3,
    });
    // Every copy appended in the commit; its row stays as the wake sent after it.
    expect(all(`SELECT DISTINCT kind, data FROM fanout_owed WHERE topic LIKE 'user/%'`)).toEqual([
      { kind: "wake", data: "" },
    ]);
    // The conversation, the hand-over's home, is owed its own wake in the commit.
    expect(
      all(`SELECT part, topic, kind, event_type, data FROM fanout_owed WHERE part = '#home'`),
    ).toEqual([
      {
        part: "#home",
        topic: "conversation/conv-1",
        kind: "wake",
        event_type: "conversation.owner-changed",
        data: "",
      },
    ]);
    expect(one(`SELECT applied, server_seq FROM idempotency_log`)).toEqual({
      applied: 1,
      server_seq: 1,
    });
  });

  test("sent again over itself, fails whole at its record", () => {
    committed(HAND);

    expect(run(HAND)).toEqual({
      failedAt: indexOf(HAND, "INSERT INTO idempotency_log"),
      constraint: true,
    });
  });

  for (const [name, owner] of [
    ["handed to someone else since", "user-9"],
    // A second hand-over of the same owner's, to the same successor, landed first.
    ["handed to the same successor since", "user-2"],
  ]) {
    test(`refused once the group was ${name}: nothing of it lands`, () => {
      db.exec(`UPDATE conversations SET created_by = '${owner}' WHERE conversation_id = 'conv-1'`);
      if (owner === "user-2")
        db.exec(`UPDATE conversation_participants SET role = 'OWNER', server_seq = 4 WHERE user_id = 'user-2' AND conversation_id = 'conv-1';
                 UPDATE conversation_participants SET role = 'MEMBER', left_at = 'then', server_seq = 4 WHERE user_id = 'user-1';
                 INSERT INTO event_seq (topic, next_seq) VALUES ('conversation/conv-1', 6);`);
      const before = members();

      committed(HAND);

      expect(
        one(`SELECT created_by FROM conversations WHERE conversation_id = 'conv-1'`)?.created_by,
      ).toBe(owner);
      // Every statement of the hand-over holds only where it applied: a
      // second hand-over to the same successor that landed first is not
      // stamped again.
      expect(members()).toEqual(before);
      const rec = one(`SELECT applied, server_seq, answer FROM idempotency_log`);
      expect([rec?.applied, rec?.server_seq]).toEqual([0, null]);
      expect(json(rec?.answer)).toMatchObject({
        error: { code: "AUTH_FORBIDDEN", details: { reason: "not_owner" } },
      });
      for (const t of ["events", "fanout_owed", "commit_marks"])
        expect(all(`SELECT * FROM ${t}`)).toEqual([]);
    });
  }
});

describe("a successor demoted since the gate", () => {
  test("is refused by its own name, and nothing of the hand-over lands", () => {
    db.exec(
      `UPDATE conversation_participants SET role = 'MEMBER' WHERE conversation_id = 'conv-1' AND user_id = 'user-2'`,
    );
    const before = members();

    committed(HAND);

    expect(
      one(`SELECT created_by FROM conversations WHERE conversation_id = 'conv-1'`)?.created_by,
    ).toBe("user-1");
    expect(members()).toEqual(before);
    const rec = one(`SELECT applied, answer FROM idempotency_log`);
    expect(rec?.applied).toBe(0);
    expect(json(rec?.answer)).toMatchObject({
      error: { code: "AUTH_FORBIDDEN", details: { reason: "successor_not_admin" } },
    });
    for (const t of ["events", "fanout_owed", "commit_marks"])
      expect(all(`SELECT * FROM ${t}`)).toEqual([]);
  });
});

describe("a signed hand-over", () => {
  test("claims the old owner's link with it, and owes the members and the old owner the chain once", () => {
    committed(SIGNED);

    expect(all(`SELECT seq, author_user_id FROM group_state_links`)).toEqual([
      { seq: 1, author_user_id: "user-1" },
    ]);
    expect(owedTopics("group-state.changed")).toEqual([
      "user/user-1/feed",
      "user/user-2/feed",
      "user/user-3/feed",
    ]);
  });

  test("whose position another link holds fails at the claim, and nothing of it is written", () => {
    db.exec(`INSERT INTO group_state_links (conversation_id, seq, link_blob, author_user_id, author_sig, created_at)
             VALUES ('conv-1', 1, 'b', 'user-3', 's', 't')`);

    expect(run(SIGNED)).toEqual({
      failedAt: indexOf(SIGNED, "INSERT INTO group_state_links"),
      constraint: true,
    });
    expect(
      one(`SELECT created_by FROM conversations WHERE conversation_id = 'conv-1'`)?.created_by,
    ).toBe("user-1");
    for (const t of ["idempotency_log", "events", "fanout_owed"])
      expect(all(`SELECT * FROM ${t}`)).toEqual([]);
  });

  test("refused, claims no link", () => {
    db.exec(`UPDATE conversations SET created_by = 'user-9' WHERE conversation_id = 'conv-1'`);

    committed(SIGNED);

    expect(all(`SELECT * FROM group_state_links`)).toEqual([]);
  });
});

// A group avatar's charge follows the group, carried by its owner.
// The old owner leaves in the hand-over, and what it was charged for moves to
// the new owner in the same commit; a standing admin's charge stays.
describe("A hand-over's group avatar charge", () => {
  test("the old owner's charge moves to the new owner, in the commit", () => {
    db.exec(`INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
             VALUES ('c:4', 'conv-1', 'user-4', 'ADMIN', 't', 'ACCEPTED');
             INSERT INTO avatar_files (cid, owner, size_bytes, charged_to)
             VALUES ('cid-a', 'conversation:conv-1', 1000, 'user-1'),
                    ('cid-b', 'conversation:conv-1', 1000, 'user-4')`);

    committed(HAND);

    expect(all(`SELECT cid, charged_to FROM avatar_files ORDER BY cid`)).toEqual([
      { cid: "cid-a", charged_to: "user-2" },
      { cid: "cid-b", charged_to: "user-4" },
    ]);
  });
});
