/**
 * room.update's commit, EXECUTED.
 *
 * The exact statements serverless/room-update commits — written to
 * tests/vectors/room-update-ops.json by its vectors_test.go, which fails when
 * the code stops producing them — run against a real SQLite with
 * db/schema.server.sql, a commit failing as the host fails it: whole, at the
 * statement that failed.
 *
 * What each case holds is the rule: the edit writes the columns it names and
 * keeps the rest; its event and every member's copy are the row as the commit
 * wrote it, at the parent's seq; the copies reach the parent's accepted members
 * alone; a room deleted before the commit is refused, and the refusal is all
 * the commit writes.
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
    JSON.parse(readFileSync(join(ROOT, "tests", "vectors", "room-update-ops.json"), "utf8")) as {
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
           VALUES ('group-1', 'GROUP', 'user-1', 't', 't', 'ACTIVE'), ('room-conv', 'CHANNEL', 'user-1', 't', 't', 'ACTIVE');
           INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, description, emoji, sort_order, created_by, created_at)
           VALUES ('room-1', 'room-conv', 'group-1', 'Old', 'about', ':)', 1, 'user-1', '2026-10-01T00:00:00.000Z');
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
           VALUES ('g:1', 'group-1', 'user-1', 'OWNER', 't', 'ACCEPTED'),
                  ('g:2', 'group-1', 'user-2', 'MEMBER', 't', NULL),
                  ('g:4', 'group-1', 'user-4', 'MEMBER', 't', 'PENDING');
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status)
           VALUES ('g:6', 'group-1', 'user-6', 'MEMBER', 't', 't', 'ACCEPTED');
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

describe("room.update", () => {
  test("writes the columns it names, keeps the rest, and announces the row as it wrote it at the parent's seq", () => {
    committed(VECTORS["rename room-1"]);

    expect(
      one(`SELECT name, description, emoji, sort_order FROM group_rooms WHERE room_id = 'room-1'`),
    ).toEqual({
      name: "Lobby",
      description: "about",
      emoji: ":)",
      sort_order: 1,
    });
    const ev = all(`SELECT seq, type, data FROM events WHERE topic = 'conversation/group-1'`);
    expect(ev.map(e => [e.seq, e.type])).toEqual([[41, "room.updated"]]);
    expect(json(ev[0].data)).toMatchObject({
      room_id: "room-1",
      conversation_id: "room-conv",
      parent_group_id: "group-1",
      name: "Lobby",
      emoji: ":)",
      server_seq: 41,
    });
    expect(one(`SELECT applied, server_seq FROM idempotency_log`)).toEqual({
      applied: 1,
      server_seq: 41,
    });
  });

  test("a value the request sets to null is written null; one it does not name is kept", () => {
    committed(VECTORS["reorder room-1"]);

    expect(one(`SELECT name, emoji, sort_order FROM group_rooms WHERE room_id = 'room-1'`)).toEqual(
      {
        name: "Old",
        emoji: null,
        sort_order: 3,
      },
    );
  });

  test("every accepted member of the parent is owed the room as written — no invitee, nobody who left", () => {
    committed(VECTORS["rename room-1"]);

    const owed = all(`SELECT part, topic, kind, event_type, data FROM fanout_owed ORDER BY topic`);
    expect(owed.map(o => `${o.kind}|${o.part}|${o.topic}|${o.event_type}|${o.data}`)).toEqual([
      // The parent's own wake, owed by the commit itself.
      "wake|#home|conversation/group-1|room.updated|",
      "wake||user/user-1/feed|room.updated|",
      "wake||user/user-2/feed|room.updated|",
    ]);
    // The copies were appended in the commit, each at its feed's first seq.
    const copies = all(
      `SELECT topic, seq, type, data FROM events WHERE topic LIKE 'user/%' ORDER BY topic`,
    );
    expect(copies.map(c => `${c.topic}|${c.seq}|${c.type}`)).toEqual([
      "user/user-1/feed|1|room.updated",
      "user/user-2/feed|1|room.updated",
    ]);
    for (const c of copies) expect(json(c.data)).toMatchObject({ name: "Lobby", server_seq: 41 });
  });

  test("a room deleted before the commit is refused: no edit, no seq, no event, no copy — the refusal recorded", () => {
    db.exec(`DELETE FROM group_rooms WHERE room_id = 'room-1'`);

    committed(VECTORS["rename room-1"]);

    const rec = one(`SELECT applied, server_seq, answer FROM idempotency_log`);
    expect(rec?.applied).toBe(0);
    expect(rec?.server_seq).toBeNull();
    expect(json(rec?.answer)).toMatchObject({
      error: { code: "NOT_FOUND", details: { reason: "no_room" } },
    });
    expect(
      one(`SELECT next_seq FROM event_seq WHERE topic = 'conversation/group-1'`)?.next_seq,
    ).toBe(40);
    expect(all(`SELECT * FROM events`)).toEqual([]);
    expect(all(`SELECT * FROM fanout_owed`)).toEqual([]);
  });

  test("a room that moved to another group meets the same refusal: the edit is of the room the lookup found", () => {
    db.exec(`UPDATE group_rooms SET parent_group_id = 'group-9' WHERE room_id = 'room-1'`);

    committed(VECTORS["rename room-1"]);

    expect(one(`SELECT name FROM group_rooms WHERE room_id = 'room-1'`)?.name).toBe("Old");
    expect(one(`SELECT applied FROM idempotency_log`)?.applied).toBe(0);
  });

  test("sent again over the first, it fails whole at its record", () => {
    committed(VECTORS["rename room-1"]);

    expect(run(VECTORS["rename room-1"])).toEqual({
      failedAt: recordIndex(VECTORS["rename room-1"]),
      constraint: true,
    });
    expect(all(`SELECT * FROM events WHERE topic = 'conversation/group-1'`)).toHaveLength(1);
    expect(all(`SELECT * FROM events WHERE topic LIKE 'user/%'`)).toHaveLength(2);
  });
});

describe("room.update across two admins", () => {
  // Two admins: user-2 is one too (the commit asks).
  beforeEach(() =>
    db.exec(`UPDATE conversation_participants SET role = 'ADMIN', acceptance_status = 'ACCEPTED'
              WHERE conversation_id = 'group-1' AND user_id = 'user-2'`),
  );
  const roomRow = () =>
    one(`SELECT name, description, server_seq FROM group_rooms WHERE room_id = 'room-1'`);
  const answers = () =>
    all(`SELECT applied, answer FROM idempotency_log ORDER BY rowid`).map(r => ({
      applied: r.applied,
      answer: json(r.answer),
    }));
  const decisions = () =>
    all(
      `SELECT entity, field, user_id, device, server_seq FROM state_decisions
        WHERE topic = 'conversation/group-1' AND kind = 'room' ORDER BY field`,
    );

  test("user-2's rename, decided before it read user-1's (base 0 < 41), is refused and the room keeps user-1's name", () => {
    committed(VECTORS["rename room-1"]); // user-1 at seq 41
    const events = all(`SELECT topic, seq FROM events ORDER BY topic, seq`);

    committed(VECTORS["user-2 renames room-1 at base 0"]);

    expect(answers()[1]).toEqual({
      applied: 0,
      answer: {
        result: null,
        error: {
          code: "CONFLICT",
          message: "stale_write",
          retryable: false,
          details: {
            reason: "stale_write",
            topic: "conversation/group-1",
            base_seq: 0,
            server_seq: 41,
            // The room as the server holds it, at the parent topic's tip: the
            // device laid its own name over the row, at the seq it stood at.
            restore: {
              type: "room.updated",
              data: expect.objectContaining({
                room_id: "room-1",
                name: "Lobby",
                posting_admins_only: 0,
                server_seq: 41,
              }),
            },
          },
        },
      },
    });
    expect(roomRow()).toEqual({ name: "Lobby", description: "about", server_seq: 41 });
    // Nothing announced, to the parent or to any feed.
    expect(all(`SELECT topic, seq FROM events ORDER BY topic, seq`)).toEqual(events);
    expect(decisions()).toEqual([
      { entity: "room-1", field: "name", user_id: "user-1", device: "did-test", server_seq: 41 },
    ]);
  });

  test("an edit of ANOTHER field by the other admin, at the same stale base, lands: fields are judged apart", () => {
    committed(VECTORS["rename room-1"]);

    committed(VECTORS["user-2 describes room-1 at base 0"]);

    expect(roomRow()).toEqual({ name: "Lobby", description: "Quiet", server_seq: 42 });
    expect(decisions().map(d => [d.field, d.user_id, d.server_seq])).toEqual([
      ["description", "user-2", 42],
      ["name", "user-1", 41],
    ]);
  });

  test("a rename that knew the last one (base 41) lands and becomes the decision", () => {
    committed(VECTORS["rename room-1"]);

    committed(VECTORS["user-2 renames room-1 at base 41"]);

    expect(roomRow()).toEqual({ name: "Hall", description: "about", server_seq: 42 });
    expect(decisions()).toEqual([
      expect.objectContaining({
        field: "name",
        user_id: "user-2",
        device: "did-B",
        server_seq: 42,
      }),
    ]);
  });

  test("a room gone keeps its own refusal even when the edit is also stale", () => {
    committed(VECTORS["rename room-1"]);
    db.exec(`DELETE FROM group_rooms WHERE room_id = 'room-1'`);

    committed(VECTORS["user-2 renames room-1 at base 0"]);

    expect(answers()[1].answer).toMatchObject({
      error: { code: "NOT_FOUND", details: { reason: "no_room" } },
    });
  });
});

// The editor is an owner or admin of the parent group as the
// commit starts. Demoted since the read, the room keeps its name and the refusal
// is named.
describe("the caller's role is asked in the commit", () => {
  test("an owner demoted after the read edits nothing", () => {
    db.exec(`UPDATE conversation_participants SET role = 'MEMBER' WHERE user_id = 'user-1'`);

    committed(VECTORS["rename room-1"]);

    // MUTATION: the role dropped from the guard — the read is the only gate.
    expect(one(`SELECT name FROM group_rooms WHERE room_id = 'room-1'`)?.name).toBe("Old");
    expect(all(`SELECT * FROM events`)).toEqual([]);
    expect(json(one(`SELECT answer FROM idempotency_log`)?.answer)).toMatchObject({
      error: { code: "AUTH_FORBIDDEN", details: { reason: "not_an_admin" } },
    });
  });
});

describe("who may post in the room", () => {
  const room = () =>
    one(`SELECT name, posting_admins_only, server_seq FROM group_rooms WHERE room_id = 'room-1'`);

  test("the flag alone is written, as 0 or 1; a rename that does not name it keeps it; the event and every copy carry it", () => {
    committed(VECTORS["close room-1 to members"]);

    // MUTATION: the column left out of `columns` — the switch writes nothing.
    expect(room()).toEqual({ name: "Old", posting_admins_only: 1, server_seq: 41 });
    const copies = all(`SELECT topic, data FROM events WHERE type = 'room.updated' ORDER BY topic`);
    expect(copies.map(c => c.topic)).toEqual([
      "conversation/group-1",
      "user/user-1/feed",
      "user/user-2/feed",
    ]);
    for (const c of copies) expect(json(c.data)).toMatchObject({ posting_admins_only: 1 });

    // An older build renames the room: the flag stays.
    committed(VECTORS["rename room-1"]);
    expect(room()).toEqual({ name: "Lobby", posting_admins_only: 1, server_seq: 42 });

    committed(VECTORS["open room-1 to members"]);
    expect(room()).toEqual({ name: "Lobby", posting_admins_only: 0, server_seq: 43 });
  });

  test("a plain member's switch is refused in the commit, carrying the room back as the server holds it", () => {
    db.exec(`UPDATE conversation_participants SET role = 'MEMBER' WHERE user_id = 'user-1'`);

    committed(VECTORS["close room-1 to members"]);

    expect(room()).toEqual({ name: "Old", posting_admins_only: 0, server_seq: null });
    // MUTATION: a plain refusal — the phone keeps the composer it closed for good.
    expect(json(one(`SELECT answer FROM idempotency_log`)?.answer)).toEqual({
      result: null,
      error: {
        code: "AUTH_FORBIDDEN",
        message: "not_an_admin",
        retryable: false,
        details: {
          reason: "not_an_admin",
          topic: "conversation/group-1",
          server_seq: 40,
          restore: {
            type: "room.updated",
            data: expect.objectContaining({
              room_id: "room-1",
              posting_admins_only: 0,
              server_seq: 40,
            }),
          },
        },
      },
    });
  });

  test("a caller who left the group is refused and given nothing of the room", () => {
    db.exec(`UPDATE conversation_participants SET left_at = 't2' WHERE user_id = 'user-1'`);

    committed(VECTORS["close room-1 to members"]);

    const answer = json(one(`SELECT answer FROM idempotency_log`)?.answer);
    expect(answer).toMatchObject({ error: { code: "AUTH_FORBIDDEN" } });
    expect((answer.error as { details: { restore: unknown } }).details.restore).toBeNull();
  });

  test("the read a refusal before the commit carries: the room at the tip, to a member of the group alone", () => {
    const [read] = VECTORS["the refusal's room read for user-2"];
    const rows = () => all(read.sql, ...(read.args ?? []));

    expect(rows()).toHaveLength(1);
    const row = rows()[0];
    expect(row.server_seq).toBe(40);
    expect(json(row.data)).toMatchObject({
      room_id: "room-1",
      posting_admins_only: 0,
      server_seq: 40,
    });

    // A join request is not in the group: told no, given nothing.
    db.exec(`UPDATE conversation_participants SET acceptance_status = 'PENDING', requested_by = 'user-2'
              WHERE user_id = 'user-2'`);
    expect(rows()).toEqual([]);
  });
});
