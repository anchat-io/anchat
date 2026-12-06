/**
 * room.delete's commit, EXECUTED.
 *
 * The exact statements serverless/room-delete commits — written to
 * tests/vectors/room-delete-ops.json by its vectors_test.go, which fails when
 * the code stops producing them — run against a real SQLite with
 * db/schema.server.sql, a commit failing as the host fails it: whole, at the
 * statement that failed.
 *
 * What each case holds is the rule: the room goes, its conversation is
 * tombstoned, its members leave and their exceptions there end, in one commit;
 * every accepted member of the parent — and nobody else — is owed room.deleted
 * at the parent's seq; a room deleted another way before the commit is done,
 * and the commit writes nothing of it but its record.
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
    JSON.parse(readFileSync(join(ROOT, "tests", "vectors", "room-delete-ops.json"), "utf8")) as {
      name: string;
      ops: Op[];
    }[]
  ).map(v => [v.name, v.ops]),
);

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, status)
           VALUES ('group-1', 'GROUP', 'user-1', 't', 't', 'ACTIVE'), ('room-conv', 'CHANNEL', 'user-1', 't', 't', 'ACTIVE'),
                  ('room-conv-2', 'CHANNEL', 'user-1', 't', 't', 'ACTIVE');
           INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
           VALUES ('room-1', 'room-conv', 'group-1', 'One', 'user-1', 't'), ('room-2', 'room-conv-2', 'group-1', 'Two', 'user-1', 't');
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, ghost_trail_exempt)
           VALUES ('g:1', 'group-1', 'user-1', 'OWNER', 't', 'ACCEPTED', 0),
                  ('g:2', 'group-1', 'user-2', 'MEMBER', 't', NULL, 0),
                  ('g:4', 'group-1', 'user-4', 'MEMBER', 't', 'PENDING', 0),
                  ('r:1', 'room-conv', 'user-1', 'OWNER', 't', 'ACCEPTED', 0),
                  ('r:2', 'room-conv', 'user-2', 'MEMBER', 't', 'ACCEPTED', 1),
                  ('r2:2', 'room-conv-2', 'user-2', 'MEMBER', 't', 'ACCEPTED', 1);
           INSERT INTO conversation_privacy_exceptions (conversation_id, user_id, ghost_trail_exempt, updated_at)
           VALUES ('room-conv', 'user-2', 1, 't'), ('room-conv-2', 'user-2', 1, 't');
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

describe("room.delete", () => {
  test("the room goes, its conversation is tombstoned, its members leave and their exceptions there end", () => {
    committed(VECTORS["delete room-1"]);

    expect(all(`SELECT room_id FROM group_rooms`)).toEqual([{ room_id: "room-2" }]);
    expect(
      one(`SELECT status, deleted_at FROM conversations WHERE conversation_id = 'room-conv'`),
    ).toEqual({
      status: "DELETED",
      deleted_at: "2026-09-16T10:00:00.000Z",
    });
    expect(
      all(`SELECT conversation_id, user_id, left_at, ghost_trail_exempt FROM conversation_participants
           WHERE conversation_id LIKE 'room-conv%' ORDER BY conversation_id, user_id`),
    ).toEqual([
      {
        conversation_id: "room-conv",
        user_id: "user-1",
        left_at: "2026-09-16T10:00:00.000Z",
        ghost_trail_exempt: 0,
      },
      {
        conversation_id: "room-conv",
        user_id: "user-2",
        left_at: "2026-09-16T10:00:00.000Z",
        ghost_trail_exempt: 0,
      },
      // Another room of the group: untouched.
      { conversation_id: "room-conv-2", user_id: "user-2", left_at: null, ghost_trail_exempt: 1 },
    ]);
    expect(all(`SELECT conversation_id FROM conversation_privacy_exceptions`)).toEqual([
      { conversation_id: "room-conv-2" },
    ]);
    // The group itself keeps its members.
    expect(
      all(
        `SELECT user_id FROM conversation_participants WHERE conversation_id = 'group-1' AND left_at IS NULL`,
      ),
    ).toHaveLength(3);
  });

  test("room.deleted stands on the parent's topic at its seq, and every accepted member of the parent is owed it", () => {
    committed(VECTORS["delete room-1"]);

    const ev = all(`SELECT seq, type, data FROM events WHERE topic = 'conversation/group-1'`);
    expect(ev.map(e => [e.seq, e.type])).toEqual([[41, "room.deleted"]]);
    expect(json(ev[0].data)).toMatchObject({
      room_id: "room-1",
      parent_group_id: "group-1",
      server_seq: 41,
    });
    const owed = all(`SELECT part, topic, kind, event_type, data FROM fanout_owed ORDER BY topic`);
    expect(owed.map(o => `${o.kind}|${o.part}|${o.topic}|${o.event_type}|${o.data}`)).toEqual([
      // The parent's own wake, owed by the commit itself.
      "wake|#home|conversation/group-1|room.deleted|",
      "wake||user/user-1/feed|room.deleted|",
      "wake||user/user-2/feed|room.deleted|",
    ]);
    // The copies were appended in the commit, each at its feed's first seq.
    const copies = all(
      `SELECT topic, seq, type, data FROM events WHERE topic LIKE 'user/%' ORDER BY topic`,
    );
    expect(copies.map(c => `${c.topic}|${c.seq}|${c.type}`)).toEqual([
      "user/user-1/feed|1|room.deleted",
      "user/user-2/feed|1|room.deleted",
    ]);
    for (const c of copies)
      expect(json(c.data)).toMatchObject({ room_id: "room-1", server_seq: 41 });
    expect(one(`SELECT applied, server_seq FROM idempotency_log`)).toEqual({
      applied: 1,
      server_seq: 41,
    });
  });

  test("a room deleted another way before the commit is done: nothing changes, no seq, no event, no copy", () => {
    db.exec(`DELETE FROM group_rooms WHERE room_id = 'room-1'`);

    committed(VECTORS["delete room-1"]);

    const rec = one(`SELECT applied, server_seq, answer FROM idempotency_log`);
    expect(rec?.applied).toBe(0);
    expect(rec?.server_seq).toBeNull();
    expect(json(rec?.answer)).toEqual({ result: { room_id: "room-1" } });
    expect(
      one(`SELECT status FROM conversations WHERE conversation_id = 'room-conv'`)?.status,
    ).toBe("ACTIVE");
    expect(
      all(
        `SELECT * FROM conversation_participants WHERE conversation_id = 'room-conv' AND left_at IS NOT NULL`,
      ),
    ).toEqual([]);
    expect(all(`SELECT * FROM conversation_privacy_exceptions`)).toHaveLength(2);
    expect(
      one(`SELECT next_seq FROM event_seq WHERE topic = 'conversation/group-1'`)?.next_seq,
    ).toBe(40);
    expect(all(`SELECT * FROM events`)).toEqual([]);
    expect(all(`SELECT * FROM fanout_owed`)).toEqual([]);
  });

  test("sent again over the first, it fails whole at its record", () => {
    committed(VECTORS["delete room-1"]);

    expect(run(VECTORS["delete room-1"])).toEqual({
      failedAt: recordIndex(VECTORS["delete room-1"]),
      constraint: true,
    });
    expect(all(`SELECT * FROM events WHERE topic = 'conversation/group-1'`)).toHaveLength(1);
    expect(all(`SELECT * FROM events WHERE topic LIKE 'user/%'`)).toHaveLength(2);
  });
});

// The deleter is an owner or admin of the parent group as the
// commit starts — from the GROUP's row: the room's own OWNER row grants nothing. Demoted since the read, the room stands and the refusal is named.
describe("the caller's role is asked in the commit", () => {
  test("an owner demoted in the group after the read deletes nothing, whatever the room's row says", () => {
    db.exec(
      `UPDATE conversation_participants SET role = 'MEMBER' WHERE conversation_id = 'group-1' AND user_id = 'user-1'`,
    );

    committed(VECTORS["delete room-1"]);

    // MUTATION: the role dropped from the guard, or read off the room's row.
    expect(all(`SELECT room_id FROM group_rooms WHERE room_id = 'room-1'`)).toHaveLength(1);
    expect(all(`SELECT * FROM events`)).toEqual([]);
    expect(json(one(`SELECT answer FROM idempotency_log`)?.answer)).toMatchObject({
      error: { code: "AUTH_FORBIDDEN", details: { reason: "not_an_admin" } },
    });
  });
});
