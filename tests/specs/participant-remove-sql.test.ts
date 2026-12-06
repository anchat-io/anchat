/**
 * participant.remove's commit, EXECUTED.
 *
 * The exact statements serverless/participant-remove commits — written to
 * tests/vectors/participant-remove-ops.json by its vectors_test.go, which fails
 * when the code stops producing them — run against a real SQLite with
 * db/schema.server.sql. What each case holds is the rule: a departure leaves
 * the group and every room of it in one commit, ends the member's exceptions
 * there, claims its link, and owes the member's own feed and every remaining
 * participant's — only while the member is still in; a member gone already is
 * answered done and nothing else is written. A pending join request withdrawn
 * this way is no member's departure: its end rides the group's ADMINS' topic
 * alone (a request is admins-only data).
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
      readFileSync(join(ROOT, "tests", "vectors", "participant-remove-ops.json"), "utf8"),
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
const owedTopics = (type?: string) =>
  all(
    `SELECT topic FROM events WHERE topic LIKE 'user/%' ${type ? "AND type = ?" : ""} ORDER BY topic`,
    ...(type ? [type] : []),
  ).map(r => r.topic);

afterEach(() => db.close());

const LEAVE = VECTORS["user-1 leaves"];
const SIGNED = VECTORS["user-1 leaves signed"];
const REMOVE = VECTORS["admin-1 removes user-2"];
const OWNER_READ = VECTORS["owner read: admin-1 removes user-2"];
const REMOVE_FROM_ROOM = VECTORS["admin-1 removes user-2 from room-1"];

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
           VALUES ('conv-1', 'GROUP', 'bob', 't', 't'),
                  ('room-1', 'CHANNEL', 'bob', 't', 't'), ('room-2', 'CHANNEL', 'bob', 't', 't');
           INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
           VALUES ('r1', 'room-1', 'conv-1', 'one', 'bob', 't'), ('r2', 'room-2', 'conv-1', 'two', 'bob', 't');
           INSERT INTO conversation_participants
             (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, invited_by, requested_by,
              left_at, ghost_trail_exempt)
           VALUES ('c:bob', 'conv-1', 'bob', 'OWNER', 't', 'ACCEPTED', NULL, NULL, NULL, 0),
                  ('c:u1', 'conv-1', 'user-1', 'MEMBER', 't', 'ACCEPTED', NULL, NULL, NULL, 1),
                  ('c:u2', 'conv-1', 'user-2', 'MEMBER', 't', 'ACCEPTED', NULL, NULL, NULL, 1),
                  ('c:a1', 'conv-1', 'admin-1', 'ADMIN', 't', 'ACCEPTED', NULL, NULL, NULL, 0),
                  ('c:inv', 'conv-1', 'invitee', 'MEMBER', 't', 'PENDING', 'bob', NULL, NULL, 0),
                  ('c:ask', 'conv-1', 'asker', 'MEMBER', 't', 'PENDING', NULL, 'asker', NULL, 0),
                  ('r1:u1', 'room-1', 'user-1', 'MEMBER', 't', 'ACCEPTED', NULL, NULL, NULL, 1),
                  ('r2:u1', 'room-2', 'user-1', 'MEMBER', 't', 'ACCEPTED', NULL, NULL, 'long ago', 0);
           INSERT INTO conversation_privacy_exceptions (conversation_id, user_id, ghost_trail_exempt, updated_at)
           VALUES ('conv-1', 'user-1', 1, 't'), ('conv-1', 'user-2', 1, 't'), ('room-1', 'user-1', 1, 't');`);
});

const rowOf = (conv: string, user: string) =>
  one(
    `SELECT left_at, server_seq, ghost_trail_exempt FROM conversation_participants
       WHERE conversation_id = ? AND user_id = ?`,
    conv,
    user,
  );
const exceptionsOf = (user: string) =>
  all(
    `SELECT conversation_id FROM conversation_privacy_exceptions WHERE user_id = ? ORDER BY 1`,
    user,
  ).map(r => r.conversation_id);

describe("a member's self-leave", () => {
  test("leaves the group and every room it is in, in one commit, each at its own seq", () => {
    committed(LEAVE);

    expect(rowOf("conv-1", "user-1")).toEqual({
      left_at: "2026-09-16T10:00:00.000Z",
      server_seq: 1,
      ghost_trail_exempt: 0,
    });
    expect(rowOf("room-1", "user-1")).toEqual({
      left_at: "2026-09-16T10:00:00.000Z",
      server_seq: 1,
      ghost_trail_exempt: 0,
    });
    // A room left long ago is neither touched nor announced.
    expect(rowOf("room-2", "user-1")).toEqual({
      left_at: "long ago",
      server_seq: null,
      ghost_trail_exempt: 0,
    });
    expect(exceptionsOf("user-1")).toEqual([]);
    expect(exceptionsOf("user-2")).toEqual(["conv-1"]);
    expect(
      all(`SELECT topic, seq, type FROM events WHERE topic LIKE 'conversation/%' ORDER BY topic`),
    ).toEqual([
      { topic: "conversation/conv-1", seq: 1, type: "participant.removed" },
      { topic: "conversation/room-1", seq: 1, type: "participant.removed" },
    ]);
    expect(
      json(one(`SELECT data FROM events WHERE topic = 'conversation/conv-1'`)?.data),
    ).toMatchObject({
      user_id: "user-1",
      left_at: "2026-09-16T10:00:00.000Z",
      server_seq: 1,
    });
    expect(all(`SELECT * FROM commit_marks`)).toEqual([]);
    expect(one(`SELECT applied, server_seq FROM idempotency_log`)).toEqual({
      applied: 1,
      server_seq: 1,
    });
  });

  test("owes its own feed and every remaining participant's — at the group's seq", () => {
    committed(LEAVE);

    const owed = all(
      `SELECT part, topic, kind, event_type, data FROM fanout_owed ORDER BY kind, part, topic`,
    );
    // Every copy is appended in the commit; its row stays as the wake sent after it.
    expect(owed.map(o => `${o.kind}|${o.part}|${o.topic}|${o.event_type}`)).toEqual([
      "wake||user/admin-1/feed|participant.removed",
      "wake||user/bob/feed|participant.removed",
      "wake||user/invitee/feed|participant.removed",
      "wake||user/user-1/feed|participant.removed-self",
      "wake||user/user-2/feed|participant.removed",
      "wake|#home|conversation/conv-1|participant.removed",
      "wake|rooms-left|conversation/room-1|participant.removed",
      "wake|rooms-left/room-1/1|user/user-1/feed|participant.removed-self",
    ]);
    for (const o of owed.filter(o => String(o.topic).startsWith("user/"))) expect(o.data).toBe("");
    // The group's own wake, owed by the commit itself where its event was
    // appended (a wake is sent as its type and ids; its data is never read).
    expect(owed.filter(o => o.part === "#home")).toEqual([
      {
        part: "#home",
        topic: "conversation/conv-1",
        kind: "wake",
        event_type: "participant.removed",
        data: "null",
      },
    ]);
    const copies = all(
      `SELECT topic, seq, type, data FROM events WHERE topic LIKE 'user/%' ORDER BY topic, seq`,
    );
    expect(copies.map(c => `${c.topic}|${c.seq}|${c.type}`)).toEqual([
      "user/admin-1/feed|1|participant.removed",
      "user/bob/feed|1|participant.removed",
      "user/invitee/feed|1|participant.removed",
      "user/user-1/feed|1|participant.removed-self",
      "user/user-1/feed|2|participant.removed-self",
      "user/user-2/feed|1|participant.removed",
    ]);
    // The group's copies carry the group's seq; the leaver's room copy follows
    // its group copy on its feed, in the order of its part.
    for (const c of copies.filter(c => json(c.data).conversation_id === "conv-1")) {
      expect(json(c.data).server_seq).toBe(1);
    }
    expect(json(copies[4].data)).toMatchObject({ conversation_id: "room-1", server_seq: 1 });
    expect(one(`SELECT next_seq FROM event_seq WHERE topic = 'user/user-1/feed'`)).toEqual({
      next_seq: 2,
    });
    // No chain moved: an unsigned departure.
    expect(owedTopics("group-state.changed")).toEqual([]);
  });

  test("sent again over itself, fails whole at its record", () => {
    committed(LEAVE);
    const events = all(`SELECT * FROM events ORDER BY topic, seq`);
    expect(events).toHaveLength(8);

    expect(run(LEAVE)).toEqual({
      failedAt: indexOf(LEAVE, "INSERT INTO idempotency_log"),
      constraint: true,
    });
    expect(all(`SELECT * FROM events ORDER BY topic, seq`)).toEqual(events);
  });

  test("of a member gone already is done, and writes nothing but its record", () => {
    db.exec(
      `UPDATE conversation_participants SET left_at = 'earlier' WHERE conversation_id = 'conv-1' AND user_id = 'user-1'`,
    );

    committed(LEAVE);

    expect(rowOf("conv-1", "user-1")).toEqual({
      left_at: "earlier",
      server_seq: null,
      ghost_trail_exempt: 1,
    });
    expect(rowOf("room-1", "user-1")?.left_at).toBeNull();
    expect(exceptionsOf("user-1")).toEqual(["conv-1", "room-1"]);
    const rec = one(`SELECT applied, server_seq, answer FROM idempotency_log`);
    expect([rec?.applied, rec?.server_seq, json(rec?.answer)]).toEqual([0, null, { result: {} }]);
    for (const t of ["event_seq", "events", "fanout_owed", "commit_marks"])
      expect(all(`SELECT * FROM ${t}`)).toEqual([]);
  });
});

describe("a signed self-leave", () => {
  test("claims its link with the departure, and owes every member and the leaver the chain once", () => {
    committed(SIGNED);

    expect(all(`SELECT seq, author_user_id FROM group_state_links`)).toEqual([
      { seq: 1, author_user_id: "user-1" },
    ]);
    expect(rowOf("conv-1", "user-1")?.server_seq).toBe(1);
    const owed = all(
      `SELECT part, topic, kind FROM fanout_owed WHERE event_type = 'group-state.changed' ORDER BY topic`,
    );
    expect(owed.map(c => c.topic)).toEqual([
      "user/admin-1/feed",
      "user/bob/feed",
      "user/user-1/feed",
      "user/user-2/feed",
    ]);
    for (const c of owed) expect([c.part, c.kind]).toEqual(["group-state", "wake"]);
    const chain = all(
      `SELECT topic, data FROM events WHERE type = 'group-state.changed' ORDER BY topic`,
    );
    expect(chain.map(c => c.topic)).toEqual([
      "user/admin-1/feed",
      "user/bob/feed",
      "user/user-1/feed",
      "user/user-2/feed",
    ]);
    for (const c of chain) expect(json(c.data)).toEqual({ conversation_id: "conv-1", seq: 1 });
  });

  test("whose position another link holds fails at the claim, and nothing of it is written", () => {
    db.exec(`INSERT INTO group_state_links (conversation_id, seq, link_blob, author_user_id, author_sig, created_at)
             VALUES ('conv-1', 1, 'b', 'bob', 's', 't')`);

    expect(run(SIGNED)).toEqual({
      failedAt: indexOf(SIGNED, "INSERT INTO group_state_links"),
      constraint: true,
    });
    expect(rowOf("conv-1", "user-1")?.left_at).toBeNull();
    for (const t of ["idempotency_log", "events", "fanout_owed"])
      expect(all(`SELECT * FROM ${t}`)).toEqual([]);
  });

  test("of a member gone already claims no link", () => {
    db.exec(
      `UPDATE conversation_participants SET left_at = 'earlier' WHERE conversation_id = 'conv-1' AND user_id = 'user-1'`,
    );

    committed(SIGNED);

    expect(all(`SELECT * FROM group_state_links`)).toEqual([]);
    expect(one(`SELECT applied FROM idempotency_log`)?.applied).toBe(0);
  });
});

describe("an admin's removal", () => {
  test("takes the target out and ends only the target's exceptions", () => {
    committed(REMOVE);

    expect(rowOf("conv-1", "user-2")?.left_at).toBe("2026-09-16T10:00:00.000Z");
    expect(rowOf("conv-1", "user-1")?.left_at).toBeNull();
    expect(exceptionsOf("user-2")).toEqual([]);
    expect(exceptionsOf("user-1")).toEqual(["conv-1", "room-1"]);
    expect(owedTopics("participant.removed-self")).toEqual(["user/user-2/feed"]);
  });
});

// The caller's right is the commit's. An admin is removed
// by the owner alone, and a caller demoted or removed after the reads removes
// nobody — each refused by its own name, the target left in.
describe("the caller's right is asked in the commit", () => {
  const refusedAs = (reason: string) => {
    committed(REMOVE);

    expect(rowOf("conv-1", "user-2")?.left_at).toBeNull();
    const rec = one(`SELECT applied, answer FROM idempotency_log`);
    expect(rec?.applied).toBe(0);
    expect(json(rec?.answer)).toMatchObject({
      result: null,
      error: { code: "AUTH_FORBIDDEN", retryable: false, details: { reason } },
    });
    for (const t of ["events", "fanout_owed"]) expect(all(`SELECT * FROM ${t}`)).toEqual([]);
  };
  const setRole = (user: string, role: string) =>
    db.exec(
      `UPDATE conversation_participants SET role = '${role}' WHERE conversation_id = 'conv-1' AND user_id = '${user}'`,
    );

  test("an admin does not remove another admin", () => {
    setRole("user-2", "ADMIN");

    // MUTATION: the target's role dropped from the guard — any admin strips any other.
    refusedAs("only_owner_removes_admin");
  });

  test("the owner removes an admin", () => {
    setRole("user-2", "ADMIN");
    setRole("admin-1", "OWNER");

    committed(REMOVE);

    expect(rowOf("conv-1", "user-2")?.left_at).toBe("2026-09-16T10:00:00.000Z");
  });

  test("an admin demoted after the read removes nobody", () => {
    setRole("admin-1", "MEMBER");

    // MUTATION: the caller's role dropped from the guard — the read is the only gate.
    refusedAs("not_an_admin");
  });

  test("an admin removed from the group after the read removes nobody", () => {
    db.exec(
      `UPDATE conversation_participants SET left_at = 'earlier' WHERE conversation_id = 'conv-1' AND user_id = 'admin-1'`,
    );

    refusedAs("not_an_admin");
  });

  test("an admin role on a row still pending is no right", () => {
    db.exec(
      `UPDATE conversation_participants SET acceptance_status = 'PENDING' WHERE conversation_id = 'conv-1' AND user_id = 'admin-1'`,
    );

    refusedAs("not_an_admin");
  });

  test("in a room, the right is the parent group's", () => {
    db.exec(`INSERT INTO conversation_participants
               (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, left_at)
             VALUES ('r1:u2', 'room-1', 'user-2', 'MEMBER', 't', 'ACCEPTED', NULL),
                    ('r1:a1', 'room-1', 'admin-1', 'ADMIN', 't', 'ACCEPTED', NULL)`);
    setRole("admin-1", "MEMBER");

    committed(REMOVE_FROM_ROOM);

    // The room's own ADMIN row grants nothing.
    expect(rowOf("room-1", "user-2")?.left_at).toBeNull();
    expect(json(one(`SELECT answer FROM idempotency_log`)?.answer)).toMatchObject({
      error: { details: { reason: "not_an_admin" } },
    });
  });
});

// The commit's half: the owner read is a read before the commit,
// and a hand-over (conversation.transfer-owner) can land between the two. The
// commit asks again, in its guard, and a miss it causes is the owner refusal.
describe("the owner is asked again in the commit", () => {
  const handOverTo = (user: string) =>
    db.exec(`UPDATE conversations SET created_by = '${user}' WHERE conversation_id = 'conv-1'`);

  const nothingRemoved = (vector: Op[], user: string, conversation: string) => {
    committed(vector);

    expect(rowOf(conversation, user)?.left_at).toBeNull();
    const rec = one(`SELECT applied, server_seq, answer FROM idempotency_log`);
    expect([rec?.applied, rec?.server_seq]).toEqual([0, null]);
    // The refusal the early read would have given: final, naming its reason.
    expect(json(rec?.answer)).toMatchObject({
      result: null,
      error: {
        code: "AUTH_FORBIDDEN",
        retryable: false,
        details: { reason: "owner_not_removable" },
      },
    });
    for (const t of ["event_seq", "events", "fanout_owed", "commit_marks"])
      expect(all(`SELECT * FROM ${t}`)).toEqual([]);
    expect(exceptionsOf(user)).toEqual(["conv-1"]);
  };

  test("a group handed to the target after the read: nothing is removed, and the answer is the refusal", () => {
    handOverTo("user-2");

    nothingRemoved(REMOVE, "user-2", "conv-1");
  });

  test("the same in a room: the room's parent group handed to the target", () => {
    handOverTo("user-2");
    db.exec(`INSERT INTO conversation_participants
               (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, left_at)
             VALUES ('r1:u2', 'room-1', 'user-2', 'MEMBER', 't', 'ACCEPTED', NULL)`);

    committed(REMOVE_FROM_ROOM);

    expect(rowOf("room-1", "user-2")?.left_at).toBeNull();
    expect(json(one(`SELECT answer FROM idempotency_log`)?.answer)).toMatchObject({
      error: { code: "AUTH_FORBIDDEN", details: { reason: "owner_not_removable" } },
    });
    expect(all(`SELECT * FROM events`)).toEqual([]);
  });

  test("the answer is given again to every later run of the request", () => {
    handOverTo("user-2");
    committed(REMOVE);
    const first = one(`SELECT answer FROM idempotency_log`)?.answer;
    // The record is what a replay is answered from (BeginWrite): the refusal, not "done".
    expect(json(first).error).toMatchObject({ code: "AUTH_FORBIDDEN" });
    expect(json(first).result).toBeNull();
  });

  test("an owner who left already is still the refusal, not 'done': the owner is named first", () => {
    handOverTo("user-2");
    db.exec(
      `UPDATE conversation_participants SET left_at = 'earlier' WHERE conversation_id = 'conv-1' AND user_id = 'user-2'`,
    );

    committed(REMOVE);

    expect(json(one(`SELECT answer FROM idempotency_log`)?.answer).error).toMatchObject({
      code: "AUTH_FORBIDDEN",
    });
  });

  test("a member who is not the owner, and not in the group any more, is still 'done'", () => {
    db.exec(
      `UPDATE conversation_participants SET left_at = 'earlier' WHERE conversation_id = 'conv-1' AND user_id = 'user-2'`,
    );

    committed(REMOVE);

    const rec = one(`SELECT applied, answer FROM idempotency_log`);
    expect([rec?.applied, json(rec?.answer)]).toEqual([0, { result: {} }]);
  });

  test("a removal of someone who is not the owner still goes through", () => {
    handOverTo("user-1");

    committed(REMOVE);

    expect(rowOf("conv-1", "user-2")?.left_at).toBe("2026-09-16T10:00:00.000Z");
    expect(one(`SELECT applied FROM idempotency_log`)?.applied).toBe(1);
  });
});

// No admin removes the group's owner. The function reads who the
// owner is before it commits (oh.RefuseOwnerRemoval); the statement is run here.
// The owner is created_by of a GROUP, or — for a room — of the room's parent
// group; never the role string on a participant row, and never a room's creator.
describe("the owner read", () => {
  const isOwner = (target: string, conversation: string) => {
    // The statement takes (target, conversation, conversation).
    return all(OWNER_READ[0].sql, target, conversation, conversation).length === 1;
  };

  test("the group's creator is its owner, whatever the role string on their row says", () => {
    db.exec(`UPDATE conversation_participants SET role = 'MEMBER' WHERE user_id = 'bob'`);

    expect(isOwner("bob", "conv-1")).toBe(true);
  });

  test("the owner is still the owner after leaving: created_by, not the row", () => {
    db.exec(`UPDATE conversation_participants SET left_at = 'before' WHERE user_id = 'bob'`);

    expect(isOwner("bob", "conv-1")).toBe(true);
  });

  test("a stale OWNER role on someone else's row makes nobody the owner", () => {
    db.exec(`UPDATE conversation_participants SET role = 'OWNER' WHERE user_id = 'user-2'`);

    expect(isOwner("user-2", "conv-1")).toBe(false);
    expect(isOwner("admin-1", "conv-1")).toBe(false);
  });

  test("in a room, the owner is its parent group's owner — the room's own creator is not", () => {
    expect(isOwner("bob", "room-1")).toBe(true);
    db.exec(`UPDATE conversations SET created_by = 'user-2' WHERE conversation_id = 'conv-1'`);

    // bob created room-1 and no longer owns its group.
    expect(isOwner("bob", "room-1")).toBe(false);
    expect(isOwner("user-2", "room-1")).toBe(true);
  });

  test("the creator of a direct chat is no owner of anything", () => {
    db.exec(
      `UPDATE conversations SET conversation_type = 'DIRECT' WHERE conversation_id = 'conv-1'`,
    );

    expect(isOwner("bob", "conv-1")).toBe(false);
  });

  test("an unknown conversation has no owner", () => {
    expect(isOwner("bob", "nowhere")).toBe(false);
  });
});

// A member who left (or was removed) and was invited again came back
// with the role the old row held — an ADMIN stayed an ADMIN, past the paid-tier
// rule participant-promote holds. A departure ends the role with the membership.
describe("a departure ends the role", () => {
  const roleOf = (user: string) =>
    one(
      `SELECT role FROM conversation_participants WHERE conversation_id = 'conv-1' AND user_id = ?`,
      user,
    )?.role;
  const setRole = (user: string, role: string) =>
    db.exec(
      `UPDATE conversation_participants SET role = '${role}' WHERE conversation_id = 'conv-1' AND user_id = '${user}'`,
    );

  test("an ADMIN who leaves reads MEMBER, and the members who stay are as they were", () => {
    setRole("user-1", "ADMIN");

    committed(LEAVE);

    expect(rowOf("conv-1", "user-1")?.left_at).toBe("2026-09-16T10:00:00.000Z");
    expect(roleOf("user-1")).toBe("MEMBER");
    expect(roleOf("admin-1")).toBe("ADMIN");
    expect(roleOf("bob")).toBe("OWNER");
    expect(roleOf("user-2")).toBe("MEMBER");
  });

  test("no admin's own request inbox is owed the leave: the admins' feeds hear it as every member's do", () => {
    db.exec(`INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
             VALUES ('c:pa', 'conv-1', 'pending-admin', 'ADMIN', 't', 'PENDING')`);

    committed(LEAVE);

    expect(all(`SELECT topic FROM fanout_owed WHERE topic LIKE 'user/%/requests'`)).toEqual([]);
    expect(owedTopics("participant.removed")).toEqual(
      expect.arrayContaining(["user/admin-1/feed", "user/bob/feed"]),
    );
  });

  test("an ADMIN the owner removes reads MEMBER", () => {
    setRole("user-2", "ADMIN");
    // Only the owner removes an admin.
    setRole("admin-1", "OWNER");

    committed(REMOVE);

    expect(rowOf("conv-1", "user-2")?.left_at).toBe("2026-09-16T10:00:00.000Z");
    expect(roleOf("user-2")).toBe("MEMBER");
  });

  test("a never-left ADMIN is not touched by someone else's departure", () => {
    setRole("user-2", "ADMIN");

    committed(LEAVE);

    expect(roleOf("user-2")).toBe("ADMIN");
    expect(rowOf("conv-1", "user-2")?.left_at).toBeNull();
  });

  // The function refuses an admin's removal of the owner, in its read and in
  // its commit ("the owner is asked again in the commit"). This is the owner's
  // row as a departure left it BEFORE that — an owner an admin removed, which
  // the namespace may still hold — and the role it keeps.
  test("the group's owner by created_by keeps the role when they leave, as it always did", () => {
    db.exec(`UPDATE conversations SET created_by = 'user-1' WHERE conversation_id = 'conv-1'`);
    setRole("user-1", "OWNER");

    committed(LEAVE);

    expect(rowOf("conv-1", "user-1")?.left_at).toBe("2026-09-16T10:00:00.000Z");
    expect(roleOf("user-1")).toBe("OWNER");
  });

  test("the creator of a direct chat holds no owner role: leaving it reads MEMBER", () => {
    db.exec(
      `UPDATE conversations SET conversation_type = 'DIRECT', created_by = 'user-1' WHERE conversation_id = 'conv-1'`,
    );

    committed(LEAVE);

    expect(roleOf("user-1")).toBe("MEMBER");
  });

  test("an OWNER role that created_by no longer names is a stale one, and ends with the departure", () => {
    setRole("user-2", "OWNER");

    committed(REMOVE);

    expect(roleOf("user-2")).toBe("MEMBER");
  });

  test("a departure that does not apply (the member is gone already) changes no role", () => {
    setRole("user-1", "ADMIN");
    db.exec(
      `UPDATE conversation_participants SET left_at = 'before' WHERE conversation_id = 'conv-1' AND user_id = 'user-1'`,
    );

    committed(LEAVE);

    expect(rowOf("conv-1", "user-1")?.left_at).toBe("before");
    expect(roleOf("user-1")).toBe("ADMIN");
  });
});

// A pending join request is admins-only data. Its requester's
// withdrawal is no member's departure: the group's topic and the members' feeds
// hear nothing of it, the group's admins' topic hears it as the row the commit
// left, and the requester's own feed hears its own end.
describe("a requester withdraws a pending join request", () => {
  const WITHDRAW = VECTORS["asker withdraws"];

  test("the end rides the admins' topic alone, at the group's seq", () => {
    committed(WITHDRAW);

    expect(rowOf("conv-1", "asker")).toMatchObject({
      left_at: "2026-10-28T11:00:00.000Z",
      server_seq: 1,
    });
    // MUTATION: the event on the group's topic — every member's device hears of a request.
    expect(all(`SELECT * FROM events WHERE topic = 'conversation/conv-1'`)).toEqual([]);
    expect(all(`SELECT * FROM fanout_owed WHERE part = '#home'`)).toEqual([]);
    const admins = all(`SELECT seq, type, data FROM events WHERE topic = 'group/conv-1/admins'`);
    expect(admins.map(e => [e.seq, e.type])).toEqual([[1, "join-request.closed"]]);
    expect(json(admins[0].data)).toMatchObject({
      user_id: "asker",
      acceptance_status: "PENDING",
      requested_by: "asker",
      left_at: "2026-10-28T11:00:00.000Z",
      server_seq: 1,
    });
    // MUTATION: the members' feeds told — a member hears of a request it never held.
    expect(owedTopics()).toEqual(["user/asker/feed"]);
    expect(owedTopics("participant.removed-self")).toEqual(["user/asker/feed"]);
    expect(all(`SELECT topic FROM fanout_owed WHERE topic LIKE 'user/%/requests'`)).toEqual([]);
  });

  test("a member's departure in the same group tells nobody of a request", () => {
    committed(VECTORS["user-2 leaves conv-1"]);

    expect(all(`SELECT * FROM events WHERE topic = 'group/conv-1/admins'`)).toEqual([]);
    expect(
      all(`SELECT type FROM events WHERE topic = 'conversation/conv-1'`).map(e => e.type),
    ).toEqual(["participant.removed"]);
  });

  test("a request approved before the commit is a member's departure, as it has become", () => {
    db.exec(`UPDATE conversation_participants SET acceptance_status = 'ACCEPTED', requested_by = NULL
              WHERE conversation_id = 'conv-1' AND user_id = 'asker'`);

    committed(WITHDRAW);

    expect(all(`SELECT * FROM events WHERE topic = 'group/conv-1/admins'`)).toEqual([]);
    expect(
      all(`SELECT type FROM events WHERE topic = 'conversation/conv-1'`).map(e => e.type),
    ).toEqual(["participant.removed"]);
    expect(owedTopics("participant.removed")).toEqual(
      expect.arrayContaining(["user/bob/feed", "user/user-2/feed"]),
    );
  });
});

// A group avatar's charge follows the group. A departed admin's
// charge moves to the owner in the departure's commit; a standing admin's stays.
describe("A departure's group avatar charge", () => {
  test("an admin removed by the owner: its charge moves to the owner, in the commit", () => {
    db.exec(`UPDATE conversation_participants SET role = 'ADMIN' WHERE participant_id = 'c:u2';
             INSERT INTO avatar_files (cid, owner, size_bytes, charged_to)
             VALUES ('cid-a', 'conversation:conv-1', 1000, 'user-2'),
                    ('cid-b', 'conversation:conv-1', 1000, 'admin-1')`);
    db.exec(`UPDATE conversations SET created_by = 'admin-1' WHERE conversation_id = 'conv-1';
             UPDATE conversation_participants SET role = 'OWNER' WHERE participant_id = 'c:a1';
             UPDATE conversation_participants SET role = 'ADMIN' WHERE participant_id = 'c:bob'`);

    committed(REMOVE);

    expect(all(`SELECT cid, charged_to FROM avatar_files ORDER BY cid`)).toEqual([
      { cid: "cid-a", charged_to: "admin-1" },
      { cid: "cid-b", charged_to: "admin-1" },
    ]);
  });

  test("a self-leave: the leaver's charge moves to the owner; a standing admin's stays", () => {
    db.exec(`INSERT INTO avatar_files (cid, owner, size_bytes, charged_to)
             VALUES ('cid-a', 'conversation:conv-1', 1000, 'user-1'),
                    ('cid-b', 'conversation:conv-1', 1000, 'admin-1')`);

    committed(LEAVE);

    expect(all(`SELECT cid, charged_to FROM avatar_files ORDER BY cid`)).toEqual([
      { cid: "cid-a", charged_to: "bob" },
      { cid: "cid-b", charged_to: "admin-1" },
    ]);
  });
});
