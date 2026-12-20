/**
 * room.create's commit, EXECUTED.
 *
 * The exact statements serverless/room-create commits — written to
 * tests/vectors/room-create-ops.json by its vectors_test.go, which fails when
 * the code stops producing them — run against a real SQLite with
 * db/schema.server.sql, a commit failing as the host fails it: whole, at the
 * statement that failed.
 *
 * What each case holds is the rule: a room is born with exactly its parent's
 * accepted members, each a MEMBER of it (the right is the group's), every row standing at the
 * room's own seq and that seq carried by an event on the room's own topic; the
 * room entity stands at the parent's seq; every member's feed is owed the room's
 * conversation, then the room; an id another row holds fails the write at the
 * change — never at its record — and writes nothing.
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
    JSON.parse(readFileSync(join(ROOT, "tests", "vectors", "room-create-ops.json"), "utf8")) as {
      name: string;
      ops: Op[];
    }[]
  ).map(v => [v.name, v.ops]),
);

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, status, crypto_model)
           VALUES ('group-1', 'GROUP', 'user-1', 't', 't', 'ACTIVE', 'archive'),
                  ('dm-1', 'DIRECT', 'user-9', 't', 't', 'ACTIVE', 'archive'),
                  ('room-theirs-conv', 'CHANNEL', 'user-9', 't', 't', 'ACTIVE', 'archive');
           INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
           VALUES ('room-theirs', 'room-theirs-conv', 'group-9', 'theirs', 'user-9', 't');
           INSERT INTO users (user_id, created_at, updated_at)
           VALUES ('user-1', 't', 't'), ('user-2', 't', 't'), ('user-3', 't', 't');
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
           VALUES ('g:1', 'group-1', 'user-1', 'OWNER', 't', 'ACCEPTED'),
                  ('g:2', 'group-1', 'user-2', 'ADMIN', 't', 'ACCEPTED'),
                  ('g:3', 'group-1', 'user-3', 'MEMBER', 't', NULL),
                  ('g:4', 'group-1', 'user-4', 'MEMBER', 't', 'PENDING'),
                  ('dm:9', 'dm-1', 'user-9', 'MEMBER', 't', 'ACCEPTED');
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, requested_by)
           VALUES ('g:5', 'group-1', 'user-5', 'MEMBER', 't', 'PENDING', 'user-5');
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status)
           VALUES ('g:6', 'group-1', 'user-6', 'ADMIN', 't', 't', 'ACCEPTED');
           -- The parent has spoken before: its seq is far from the room's.
           INSERT INTO event_seq (topic, next_seq) VALUES ('conversation/group-1', 40);`);
});
afterEach(() => db.close());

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
  if ("failedAt" in r) throw new Error(`statement ${r.failedAt} failed`);
  return r;
};
const all = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...(args as never[])) as Rows;
const one = (sql: string, ...args: unknown[]) => all(sql, ...args)[0];
const recordIndex = (ops: Op[]) =>
  ops.findIndex(o => o.sql.includes("INSERT INTO idempotency_log"));
const json = (v: unknown) => JSON.parse(String(v)) as Record<string, unknown>;

describe("room.create", () => {
  test("a room is born open, or read only in the very insert that creates it", () => {
    committed(VECTORS["create room-1"]);
    committed(VECTORS["create a read-only room"]);

    expect(
      all(
        `SELECT room_id, posting_admins_only FROM group_rooms WHERE room_id IN ('room-1', 'room-4') ORDER BY room_id`,
      ),
    ).toEqual([
      { room_id: "room-1", posting_admins_only: 0 },
      { room_id: "room-4", posting_admins_only: 1 },
    ]);
    // Every member is told of the room as it was born: read only.
    const announced = all(
      `SELECT data FROM events WHERE type = 'room.created' AND data LIKE '%room-4%'`,
    );
    expect(announced.length).toBeGreaterThan(0);
    for (const e of announced) expect(json(e.data)).toMatchObject({ posting_admins_only: 1 });
  });

  test("the room is born with its parent's accepted members, each a MEMBER whatever the role in the group, at the room's own seq", () => {
    committed(VECTORS["create room-1"]);

    expect(
      one(
        `SELECT conversation_type, crypto_model FROM conversations WHERE conversation_id = 'room-conv'`,
      ),
    ).toEqual({
      conversation_type: "CHANNEL",
      crypto_model: "archive",
    });
    expect(
      one(`SELECT parent_group_id, conversation_id FROM group_rooms WHERE room_id = 'room-1'`),
    ).toEqual({
      parent_group_id: "group-1",
      conversation_id: "room-conv",
    });
    // Neither an invitee still pending, nor a join request, nor one who left.
    expect(
      all(`SELECT participant_id, user_id, role, acceptance_status, server_seq, join_seq FROM conversation_participants
           WHERE conversation_id = 'room-conv' ORDER BY user_id`),
    ).toEqual([
      {
        participant_id: "room-conv:user-1",
        user_id: "user-1",
        role: "MEMBER",
        acceptance_status: "ACCEPTED",
        server_seq: 1,
        join_seq: 0,
      },
      {
        participant_id: "room-conv:user-2",
        user_id: "user-2",
        role: "MEMBER",
        acceptance_status: "ACCEPTED",
        server_seq: 1,
        join_seq: 0,
      },
      {
        participant_id: "room-conv:user-3",
        user_id: "user-3",
        role: "MEMBER",
        acceptance_status: "ACCEPTED",
        server_seq: 1,
        join_seq: 0,
      },
    ]);
    expect(all(`SELECT * FROM commit_marks`)).toEqual([]);
  });

  test("the room's own topic carries the seq its rows stand at; the room entity stands at the parent's", () => {
    committed(VECTORS["create room-1"]);

    const roomEvents = all(
      `SELECT seq, type, data FROM events WHERE topic = 'conversation/room-conv'`,
    );
    expect(roomEvents.map(e => [e.seq, e.type])).toEqual([[1, "conversation.created"]]);
    const created = json(roomEvents[0].data);
    expect(created).toMatchObject({
      conversation_id: "room-conv",
      conversation_type: "CHANNEL",
      crypto_model: "archive",
      server_seq: 1,
    });
    const embedded = created.participants as Record<string, unknown>[];
    expect(embedded.map(p => [p.user_id, p.role, p.server_seq]).sort()).toEqual([
      ["user-1", "MEMBER", 1],
      ["user-2", "MEMBER", 1],
      ["user-3", "MEMBER", 1],
    ]);

    const parent = all(`SELECT seq, type, data FROM events WHERE topic = 'conversation/group-1'`);
    expect(parent.map(e => [e.seq, e.type])).toEqual([[41, "room.created"]]);
    expect(json(parent[0].data)).toMatchObject({
      room_id: "room-1",
      conversation_id: "room-conv",
      parent_group_id: "group-1",
      server_seq: 41,
    });

    const rec = one(`SELECT applied, server_seq, answer FROM idempotency_log`);
    expect(rec?.server_seq).toBe(41);
    expect(json(rec?.answer)).toMatchObject({
      result: { room_id: "room-1", conversation_id: "room-conv", server_seq: 41 },
    });
  });

  test("every member's feed is owed the room's conversation at the room's seq, then the room at the parent's", () => {
    committed(VECTORS["create room-1"]);

    const owed = all(
      `SELECT kind, part, topic, event_type, data FROM fanout_owed ORDER BY kind, topic, part`,
    );
    expect(owed.map(o => `${o.kind}|${o.part}|${o.topic}|${o.event_type}`)).toEqual([
      // The parent's own wake, owed by the commit itself.
      "wake|#home|conversation/group-1|room.created",
      "wake|room|conversation/room-conv|conversation.created",
      "wake|room/room-conv/1|user/user-1/feed|conversation.created",
      "wake|room/room-conv/2|user/user-1/feed|room.created",
      "wake|room/room-conv/1|user/user-2/feed|conversation.created",
      "wake|room/room-conv/2|user/user-2/feed|room.created",
      "wake|room/room-conv/1|user/user-3/feed|conversation.created",
      "wake|room/room-conv/2|user/user-3/feed|room.created",
    ]);
    // The copies were appended in the commit; each owed row is the wake sent after it.
    for (const o of owed.filter(o => o.topic !== "conversation/room-conv")) expect(o.data).toBe("");

    // Each feed holds the room's conversation, then the room — in the order of their parts.
    const copies = all(
      `SELECT topic, seq, type, data FROM events WHERE topic LIKE 'user/%' ORDER BY topic, seq`,
    );
    expect(copies.map(c => `${c.topic}|${c.seq}|${c.type}`)).toEqual([
      "user/user-1/feed|1|conversation.created",
      "user/user-1/feed|2|room.created",
      "user/user-2/feed|1|conversation.created",
      "user/user-2/feed|2|room.created",
      "user/user-3/feed|1|conversation.created",
      "user/user-3/feed|2|room.created",
    ]);
    expect(
      all(`SELECT topic, next_seq FROM event_seq WHERE topic LIKE 'user/%' ORDER BY topic`),
    ).toEqual(
      ["user/user-1/feed", "user/user-2/feed", "user/user-3/feed"].map(topic => ({
        topic,
        next_seq: 2,
      })),
    );
    for (const c of copies.filter(c => c.type === "conversation.created")) {
      const d = json(c.data);
      expect(d.server_seq).toBe(1);
      expect((d.participants as unknown[]).length).toBe(3);
    }
    for (const c of copies.filter(c => c.type === "room.created")) {
      expect(json(c.data)).toMatchObject({ room_id: "room-1", server_seq: 41 });
    }
  });

  test("sent again over the first, it fails whole at its record", () => {
    committed(VECTORS["create room-1"]);

    expect(run(VECTORS["create room-1"])).toEqual({
      failedAt: recordIndex(VECTORS["create room-1"]),
      constraint: true,
    });
    expect(
      one(`SELECT next_seq FROM event_seq WHERE topic = 'conversation/group-1'`)?.next_seq,
    ).toBe(41);
    expect(all(`SELECT * FROM events WHERE topic LIKE 'conversation/%'`)).toHaveLength(2);
    expect(all(`SELECT * FROM events WHERE topic LIKE 'user/%'`)).toHaveLength(6);
  });

  for (const name of ["a conversation id another holds", "a room id another holds"]) {
    test(`${name} fails at the change, never at its record, and writes nothing`, () => {
      const ops = VECTORS[name];

      const r = run(ops);

      expect("failedAt" in r && r.constraint).toBe(true);
      expect("failedAt" in r && r.failedAt).toBeGreaterThan(recordIndex(ops));
      // The DM keeps its one participant; nobody of the group is written into it.
      expect(
        all(`SELECT user_id FROM conversation_participants WHERE conversation_id = 'dm-1'`),
      ).toEqual([{ user_id: "user-9" }]);
      expect(
        one(`SELECT parent_group_id FROM group_rooms WHERE room_id = 'room-theirs'`)
          ?.parent_group_id,
      ).toBe("group-9");
      expect(all(`SELECT * FROM idempotency_log`)).toEqual([]);
      expect(all(`SELECT * FROM events`)).toEqual([]);
      expect(all(`SELECT * FROM fanout_owed`)).toEqual([]);
    });
  }
});

// The creator is an owner or admin of the parent as the commit
// starts, not only at the read before it. Demoted since, nothing of the room is
// written — no conversation, no link, no member, no event — and the refusal is
// named.
describe("the caller's role is asked in the commit", () => {
  test("an owner demoted after the read creates no room", () => {
    db.exec(`UPDATE conversation_participants SET role = 'MEMBER' WHERE user_id = 'user-1'`);

    committed(VECTORS["create room-1"]);

    // MUTATION: the guard dropped, or an insert not held back by it.
    expect(
      all(
        `SELECT * FROM conversations WHERE conversation_type = 'CHANNEL' AND created_by = 'user-1'`,
      ),
    ).toEqual([]);
    expect(all(`SELECT * FROM group_rooms WHERE parent_group_id = 'group-1'`)).toEqual([]);
    expect(all(`SELECT * FROM events`)).toEqual([]);
    expect(all(`SELECT * FROM fanout_owed`)).toEqual([]);
    expect(all(`SELECT * FROM commit_marks`)).toEqual([]);
    const rec = one(`SELECT applied, answer FROM idempotency_log`);
    expect(rec?.applied).toBe(0);
    expect(json(rec?.answer)).toMatchObject({
      error: { code: "AUTH_FORBIDDEN", details: { reason: "not_an_admin" } },
    });
  });
});

describe("the rooms a group holds are held to their limit in the room's commit", () => {
  const ops = () => VECTORS["create room-1"];
  const boundIndex = () =>
    ops().findIndex(o => o.sql.includes("INSERT INTO group_rooms SELECT * FROM group_rooms"));
  const limit = () => {
    const args = ops()[boundIndex()].args as number[];
    return Number(args[args.length - 1]);
  };
  /** `n` rooms of group-1 already. */
  const rooms = (n: number) => {
    const add = db.prepare(
      `INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
       VALUES (?, ?, 'group-1', 'r', 'user-1', 't')`,
    );
    for (let i = 0; i < n; i++) add.run(`have-${i}`, `have-conv-${i}`);
  };

  test("the last room is made", () => {
    expect(limit()).toBe(20);
    rooms(limit() - 1);
    committed(ops());
  });

  test("one past the limit fails at the limit's statement, on a key, and writes nothing", () => {
    rooms(limit());
    // MUTATION: the statement dropped — one admin makes rooms without end.
    expect(run(ops())).toEqual({ failedAt: boundIndex(), constraint: true });
    expect(
      db.prepare(`SELECT COUNT(*) AS n FROM group_rooms WHERE parent_group_id = 'group-1'`).get(),
    ).toEqual({ n: limit() });
  });
});
