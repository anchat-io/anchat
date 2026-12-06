/**
 * message-request.accept's commit, EXECUTED.
 *
 * The exact statements serverless/message-request-accept commits — written to
 * tests/vectors/message-request-accept-ops.json by its vectors_test.go, which
 * fails when the code stops producing them — run against a real SQLite with
 * db/schema.server.sql, a commit failing as the host fails it: whole.
 *
 * What each case holds is the rule: the caller's own pending invitation is
 * accepted at the conversation's seq — a group's floor just below it — the
 * member put in every room of a group, and every accepted member's feed
 * and inbox owed one copy, in a fixed number of statements however many there
 * are; anything else — a join request, an invitation answered or withdrawn —
 * touches nothing; sent twice, it commits once. A DM's request and accept never
 * reach the server (they are deposits).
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
      readFileSync(join(ROOT, "tests", "vectors", "message-request-accept-ops.json"), "utf8"),
    ) as { name: string; ops: Op[] }[]
  ).map(v => [v.name, v.ops]),
);

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, status)
           VALUES ('g1', 'GROUP', 'user-1', 't', 't', 'ACTIVE'),
                  ('room-1', 'CHANNEL', 'user-1', 't', 't', 'ACTIVE');
           INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
           VALUES ('r1', 'room-1', 'g1', 'one', 'user-1', 't');
           INSERT INTO users (user_id, created_at, updated_at)
           VALUES ('user-1', 't', 't'), ('user-2', 't', 't'), ('M', 't', 't'),
                  ('GONE', 't', 't'), ('I', 't', 't');
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
           VALUES ('g1:user-1', 'g1', 'user-1', 'OWNER', 't', 'ACCEPTED'),
                  ('g1:M', 'g1', 'M', 'MEMBER', 't', NULL);
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status)
           VALUES ('g1:GONE', 'g1', 'GONE', 'MEMBER', 't', 't', 'ACCEPTED');
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, invited_by)
           VALUES ('g1:user-2', 'g1', 'user-2', 'MEMBER', 't', 'PENDING', 'user-1'),
                  ('g1:I', 'g1', 'I', 'MEMBER', 't', 'PENDING', 'user-1');
           INSERT INTO event_seq (topic, next_seq) VALUES ('conversation/g1', 7);`);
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
const GROUP = VECTORS["user-2 accepts g1"];
const GROUP_OF_A_FREE_CREATOR = VECTORS["user-2 accepts g1 of a Free creator"];
const row = (conv: string) =>
  one(
    `SELECT acceptance_status, invited_by, join_seq, server_seq, joined_at FROM conversation_participants
       WHERE conversation_id = ? AND user_id = 'user-2'`,
    conv,
  );
const users = (v: unknown) => ((v as Record<string, unknown>[]) ?? []).map(p => p.user_id).sort();

describe("accepting an invitation to a group", () => {
  test("admits the member at the conversation's seq, floor just below it, and puts them in every room", () => {
    committed(GROUP);

    expect(row("g1")).toEqual({
      acceptance_status: "ACCEPTED",
      invited_by: "user-1",
      join_seq: 7,
      server_seq: 8,
      joined_at: "2026-10-06T10:00:00.000Z",
    });
    expect(row("room-1")).toMatchObject({
      acceptance_status: "ACCEPTED",
      join_seq: 0,
      server_seq: 1,
    });
    const ev = all(
      `SELECT topic, seq, type, data FROM events WHERE topic LIKE 'conversation/%' ORDER BY topic`,
    );
    expect(ev.map(e => [e.topic, e.seq, e.type])).toEqual([
      ["conversation/g1", 8, "message-request.accepted"],
      ["conversation/room-1", 1, "conversation.created"],
    ]);
    const accepted = json(ev[0].data);
    // The row as written, its provenance with it.
    expect(accepted).toMatchObject({
      user_id: "user-2",
      acceptance_status: "ACCEPTED",
      invited_by: "user-1",
      server_seq: 8,
    });
    // No profile rides an event: a name reaches a device as a pulled, encrypted blob.
    expect(accepted.user_profiles).toBeUndefined();
    expect(json(one(`SELECT answer FROM idempotency_log`)?.answer)).toEqual({
      result: { server_seq: 8 },
    });
  });

  test("owes every accepted member's feed and inbox one copy — the acceptor's too — and the acceptor the conversation", () => {
    committed(GROUP);

    // Every copy is appended in the commit; the row each leaves owed is the
    // wake sent after it.
    const owed = all(
      `SELECT part, topic, kind, event_type, data FROM fanout_owed ORDER BY kind, topic, part`,
    );
    expect(owed.map(o => `${o.kind}|${o.topic}|${o.part}|${o.event_type}`)).toEqual([
      // The conversation's own wake, owed by the commit like every copy.
      "wake|conversation/g1|#home|message-request.accepted",
      "wake|conversation/room-1|rooms-joined|conversation.created",
      "wake|user/M/feed||message-request.accepted",
      "wake|user/M/requests||message-request.accepted",
      "wake|user/user-1/feed||message-request.accepted",
      "wake|user/user-1/requests||message-request.accepted",
      "wake|user/user-2/feed||message-request.accepted",
      "wake|user/user-2/feed|rooms-joined/room-1/1|conversation.created",
      "wake|user/user-2/feed|rooms-joined/room-1/2|room.created",
      "wake|user/user-2/feed|snapshot|conversation.updated",
      "wake|user/user-2/requests||message-request.accepted",
    ]);
    // Several to one feed stand at its next seqs, in the order of their part.
    const copies = all(
      `SELECT topic, seq, type, data FROM events WHERE topic LIKE 'user/%' ORDER BY topic, seq`,
    );
    expect(copies.map(c => `${c.topic}|${c.seq}|${c.type}`)).toEqual([
      "user/M/feed|1|message-request.accepted",
      "user/M/requests|1|message-request.accepted",
      "user/user-1/feed|1|message-request.accepted",
      "user/user-1/requests|1|message-request.accepted",
      "user/user-2/feed|1|message-request.accepted",
      "user/user-2/feed|2|conversation.created",
      "user/user-2/feed|3|room.created",
      "user/user-2/feed|4|conversation.updated",
      "user/user-2/requests|1|message-request.accepted",
    ]);
    for (const c of copies.filter(c => c.type === "message-request.accepted")) {
      expect(json(c.data)).toMatchObject({
        user_id: "user-2",
        acceptance_status: "ACCEPTED",
        server_seq: 8,
      });
    }
    const snapshot = json(copies.find(c => c.type === "conversation.updated")?.data);
    expect(snapshot).toMatchObject({ conversation_id: "g1", server_seq: 8 });
    expect(users(snapshot.participants)).toEqual(["I", "M", "user-1", "user-2"]);
  });

  test("in a fixed number of statements however many members there are", () => {
    const values = Array.from(
      { length: 300 },
      (_, i) => `('g1:X${i}', 'g1', 'X${i}', 'MEMBER', 't', 'ACCEPTED')`,
    );
    db.exec(`INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
             VALUES ${values.join(", ")}`);

    committed(GROUP);

    expect(GROUP.length).toBeLessThan(40);
    expect(
      all(
        `SELECT * FROM fanout_owed WHERE event_type = 'message-request.accepted' AND part != '#home'`,
      ),
    ).toHaveLength(2 * 303);
    // The conversation's own wake is one row, however many members there are.
    expect(all(`SELECT topic FROM fanout_owed WHERE part = '#home'`)).toEqual([
      { topic: "conversation/g1" },
    ]);
    expect(
      all(`SELECT * FROM events WHERE topic LIKE 'user/%' AND type = 'message-request.accepted'`),
    ).toHaveLength(2 * 303);
  });

  test("sent again over the first, fails whole at its record", () => {
    committed(GROUP);

    const again = run(GROUP);

    const record = GROUP.findIndex(o => o.sql.includes("INSERT INTO idempotency_log"));
    expect(again).toEqual({ failedAt: record, constraint: true });
  });
});

describe("no DM rule rides the accept", () => {
  test("no statement names a DM or a person's block, and the floor has no DM case", () => {
    // MUTATION: the DM floor or the DM block (B-7) brought back.
    for (const ops of [GROUP, GROUP_OF_A_FREE_CREATOR]) {
      for (const op of ops) {
        expect({ sql: op.sql, dm: /DIRECT|user_blocks/.test(op.sql) }).toEqual({
          sql: op.sql,
          dm: false,
        });
      }
    }
  });
});

describe("an accept of anything but the caller's own pending invitation writes its refusal and nothing else", () => {
  test.each([
    [
      "a join request of their own",
      `UPDATE conversation_participants SET requested_by = 'user-2', invited_by = NULL WHERE conversation_id = 'g1' AND user_id = 'user-2'`,
    ],
    [
      "accepted already",
      `UPDATE conversation_participants SET acceptance_status = 'ACCEPTED' WHERE conversation_id = 'g1' AND user_id = 'user-2'`,
    ],
    [
      "withdrawn",
      `UPDATE conversation_participants SET left_at = 'w' WHERE conversation_id = 'g1' AND user_id = 'user-2'`,
    ],
  ])("%s", (_, state) => {
    db.exec(state);
    const before = row("g1");

    committed(GROUP);

    expect(row("g1")).toEqual(before);
    expect(row("room-1")).toBeUndefined();
    const rec = one(`SELECT applied, answer FROM idempotency_log`);
    expect(rec?.applied).toBe(0);
    expect(json(rec?.answer)).toMatchObject({
      error: { code: "CONFLICT", details: { reason: "not_pending" } },
    });
    expect(all(`SELECT * FROM events`)).toEqual([]);
    expect(all(`SELECT * FROM fanout_owed`)).toEqual([]);
    expect(one(`SELECT next_seq FROM event_seq WHERE topic = 'conversation/g1'`)?.next_seq).toBe(7);
  });
});

// The group's seats, judged in the commit.
describe("a Free group's seats, held in the accept's commit", () => {
  const recorded = () =>
    one(`SELECT applied, answer FROM idempotency_log`) as { applied: number; answer: string };

  test("a Free creator's group with four accepted members takes the fifth", () => {
    db.exec(`INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
             VALUES ('g1:A1', 'g1', 'A1', 'MEMBER', 't', 'ACCEPTED'), ('g1:A2', 'g1', 'A2', 'MEMBER', 't', 'ACCEPTED'),
                    ('g1:A3', 'g1', 'A3', 'MEMBER', 't', 'ACCEPTED')`);

    committed(GROUP_OF_A_FREE_CREATOR);

    expect(row("g1")).toMatchObject({ acceptance_status: "ACCEPTED" });
  });

  test("a Free group with five accepted members takes no sixth, refused group_full", () => {
    db.exec(`INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
             VALUES ('g1:A1', 'g1', 'A1', 'MEMBER', 't', 'ACCEPTED'), ('g1:A2', 'g1', 'A2', 'MEMBER', 't', 'ACCEPTED'),
                    ('g1:A3', 'g1', 'A3', 'MEMBER', 't', 'ACCEPTED'), ('g1:A4', 'g1', 'A4', 'MEMBER', 't', 'ACCEPTED')`);

    committed(GROUP_OF_A_FREE_CREATOR);

    expect(row("g1")).toMatchObject({ acceptance_status: "PENDING" });
    expect(json(recorded().answer)).toMatchObject({
      error: { code: "TIER_GATE", details: { reason: "group_full" } },
    });
  });
});

// A paid creator's public group holds up to 1024 accepted
// members — the ceiling the commit holds beside the plan's cap, refused by its
// own name (CONFLICT group_max_members: no upgrade lifts it).
describe("a public group's ceiling, held in the accept's commit", () => {
  const recorded = () =>
    one(`SELECT applied, answer FROM idempotency_log`) as { applied: number; answer: string };
  /** Accepted members until the group holds `n` (the owner is one). */
  const fillTo = (n: number) =>
    db.exec(`WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ${n - 1})
             INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
             SELECT 'g1:F' || i, 'g1', 'F' || i, 'MEMBER', 't', 'ACCEPTED' FROM k`);
  const accepted = () =>
    Number(
      one(`SELECT COUNT(*) AS n FROM conversation_participants
           WHERE conversation_id = 'g1' AND left_at IS NULL AND acceptance_status = 'ACCEPTED'`).n,
    );

  test("1023 accepted: the accept takes the 1024th seat", () => {
    fillTo(1023);
    expect(accepted()).toBe(1023);

    committed(GROUP);

    expect(row("g1")).toMatchObject({ acceptance_status: "ACCEPTED" });
    expect(accepted()).toBe(1024);
  });

  test("1024 accepted: no 1025th, refused group_max_members, the invitation still there", () => {
    fillTo(1024);

    committed(GROUP);

    expect(row("g1")).toMatchObject({ acceptance_status: "PENDING" });
    expect(recorded().applied).toBe(0);
    expect(json(recorded().answer)).toMatchObject({
      error: { code: "CONFLICT", details: { reason: "group_max_members" } },
    });
  });

  test("a row created at the old cap of 256 is held to 1024 like every other", () => {
    db.exec(`UPDATE conversations SET max_participants = 256 WHERE conversation_id = 'g1'`);
    fillTo(256);

    committed(GROUP);

    // MUTATION: the row's own number read — a group made before the decision stuck at 256.
    expect(row("g1")).toMatchObject({ acceptance_status: "ACCEPTED" });
  });
});
