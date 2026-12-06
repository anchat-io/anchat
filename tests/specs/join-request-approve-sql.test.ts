/**
 * join-request.approve's commit, EXECUTED.
 *
 * The exact statements serverless/join-request-approve commits — written to
 * tests/vectors/join-request-approve-ops.json by its vectors_test.go, which
 * fails when the code stops producing them — run against a real SQLite with
 * db/schema.server.sql, a commit failing as the host fails it: whole.
 *
 * What each case holds is the rule: a current, pending JOIN REQUEST is approved
 * at the conversation's seq, its link claimed, the member put in every room of
 * the group, and each audience owed exactly its copy — the requester, the other
 * members, the group's ADMINS' topic (the request's close: a request is
 * admins-only data), the chain's members; anything else — approved,
 * withdrawn, an invitation — touches nothing, its link neither; a position
 * another link holds fails the commit at the claim; sent twice, it commits once.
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
      readFileSync(join(ROOT, "tests", "vectors", "join-request-approve-ops.json"), "utf8"),
    ) as { name: string; ops: Op[] }[]
  ).map(v => [v.name, v.ops]),
);

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, status, is_public)
           VALUES ('g1', 'GROUP', 'admin-1', 't', 't', 'ACTIVE', 1),
                  ('room-1', 'CHANNEL', 'admin-1', 't', 't', 'ACTIVE', 0),
                  ('room-2', 'CHANNEL', 'admin-1', 't', 't', 'ACTIVE', 0);
           INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
           VALUES ('r1', 'room-1', 'g1', 'one', 'admin-1', 't'), ('r2', 'room-2', 'g1', 'two', 'admin-1', 't');
           INSERT INTO users (user_id, created_at, updated_at)
           VALUES ('admin-1', 't', 't'), ('admin-2', 't', 't'), ('M', 't', 't'),
                  ('user-2', 't', 't'), ('GONE', 't', 't'), ('I', 't', 't');
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
           VALUES ('g1:admin-1', 'g1', 'admin-1', 'OWNER', 't', 'ACCEPTED'),
                  ('g1:admin-2', 'g1', 'admin-2', 'ADMIN', 't', 'ACCEPTED'),
                  ('g1:M', 'g1', 'M', 'MEMBER', 't', 'ACCEPTED'),
                  ('room-1:admin-1', 'room-1', 'admin-1', 'OWNER', 't', 'ACCEPTED');
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status)
           VALUES ('g1:GONE', 'g1', 'GONE', 'ADMIN', 't', 't', 'ACCEPTED');
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, invited_by)
           VALUES ('g1:I', 'g1', 'I', 'MEMBER', 't', 'PENDING', 'admin-1');
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, requested_by)
           VALUES ('p-2', 'g1', 'user-2', 'MEMBER', 't', 'PENDING', 'user-2');
           INSERT INTO group_state_links (conversation_id, seq, link_blob, author_user_id, author_sig, created_at)
           VALUES ('g1', 0, 'genesis', 'admin-1', 'sig-0', 't');
           INSERT INTO event_seq (topic, next_seq) VALUES ('conversation/g1', 5), ('conversation/room-2', 2);`);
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
const SIGNED = VECTORS["approve user-2 signed"];
const UNSIGNED = VECTORS["approve user-2 unsigned"];
const requester = () =>
  one(`SELECT acceptance_status, left_at, invited_by, requested_by, join_seq, server_seq, joined_at
       FROM conversation_participants WHERE conversation_id = 'g1' AND user_id = 'user-2'`);
const roomRows = () =>
  all(`SELECT conversation_id, role, acceptance_status, join_seq, server_seq FROM conversation_participants
       WHERE user_id = 'user-2' AND conversation_id LIKE 'room-%' ORDER BY conversation_id`);
const links = () => all(`SELECT seq, author_user_id FROM group_state_links ORDER BY seq`);
const nothingWritten = () => {
  expect(roomRows()).toEqual([]);
  expect(links()).toEqual([{ seq: 0, author_user_id: "admin-1" }]);
  expect(all(`SELECT * FROM events`)).toEqual([]);
  expect(all(`SELECT * FROM fanout_owed`)).toEqual([]);
  expect(all(`SELECT * FROM commit_marks`)).toEqual([]);
  expect(one(`SELECT next_seq FROM event_seq WHERE topic = 'conversation/g1'`)?.next_seq).toBe(5);
};
const users = (v: unknown) => ((v as Record<string, unknown>[]) ?? []).map(p => p.user_id).sort();

describe("an approval names no admin", () => {
  test("the close rides the admins' topic whoever the admins are — a pending admin's inbox neither", () => {
    db.exec(`INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
             VALUES ('g1:PA', 'g1', 'PA', 'ADMIN', 't', 'PENDING')`);

    committed(UNSIGNED);

    const inboxes = all(
      `SELECT DISTINCT topic FROM fanout_owed WHERE topic LIKE 'user/%/requests' OR topic LIKE 'group/%' ORDER BY topic`,
    ).map(r => r.topic);
    expect(inboxes).toEqual(["group/g1/admins", "user/user-2/requests"]);
  });
});

describe("an approval of a pending join request", () => {
  test("admits the member at the conversation's seq, claims its link, and puts them in every room", () => {
    committed(SIGNED);

    expect(requester()).toEqual({
      acceptance_status: "ACCEPTED",
      left_at: null,
      invited_by: null,
      requested_by: null,
      join_seq: 5,
      server_seq: 6,
      joined_at: "2026-10-04T10:00:00.000Z",
    });
    expect(links()).toEqual([
      { seq: 0, author_user_id: "admin-1" },
      { seq: 1, author_user_id: "admin-1" },
    ]);
    // Each room at its own seq, the floor just below the event announcing them.
    expect(roomRows()).toEqual([
      {
        conversation_id: "room-1",
        role: "MEMBER",
        acceptance_status: "ACCEPTED",
        join_seq: 0,
        server_seq: 1,
      },
      {
        conversation_id: "room-2",
        role: "MEMBER",
        acceptance_status: "ACCEPTED",
        join_seq: 2,
        server_seq: 3,
      },
    ]);
    const ev = all(
      `SELECT topic, seq, type, data FROM events WHERE topic LIKE 'conversation/%' ORDER BY topic`,
    );
    expect(ev.map(e => [e.topic, e.seq, e.type])).toEqual([
      ["conversation/g1", 6, "join-request.approved"],
      ["conversation/room-1", 1, "conversation.created"],
      ["conversation/room-2", 3, "conversation.created"],
    ]);
    const approved = json(ev[0].data);
    expect(approved).toMatchObject({
      user_id: "user-2",
      acceptance_status: "ACCEPTED",
      server_seq: 6,
    });
    // No profile rides an event: a name reaches a device as a pulled, encrypted blob.
    expect(approved.user_profiles).toBeUndefined();
    // The answer names the link it committed, stored in the record.
    expect(json(one(`SELECT answer FROM idempotency_log`)?.answer)).toEqual({
      result: {
        server_seq: 6,
        group_state_link: { seq: 1, author_sig_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
      },
    });
    expect(all(`SELECT * FROM commit_marks`)).toEqual([]);
  });

  test("owes each audience exactly its copy", () => {
    committed(SIGNED);

    const owed = all(
      `SELECT part, topic, kind, event_type, data FROM fanout_owed ORDER BY kind, topic, part`,
    );
    // Every copy is appended in the commit; its row stays as the wake sent after it.
    expect(owed.map(o => `${o.kind}|${o.topic}|${o.part}|${o.event_type}`)).toEqual([
      // The conversation's own wake, owed by the commit like every copy.
      "wake|conversation/g1|#home|join-request.approved",
      "wake|conversation/room-1|rooms-joined|conversation.created",
      "wake|conversation/room-2|rooms-joined|conversation.created",
      // The request's close, on the admins' topic, where every owner and admin
      // reads the requests (one promoted later replays it).
      "wake|group/g1/admins|join-request|join-request.approved",
      // Every current accepted member is told the chain moved — the newcomer
      // among them, never one who left nor an invitee.
      "wake|user/M/feed|group-state|group-state.changed",
      "wake|user/admin-1/feed|group-state|group-state.changed",
      "wake|user/admin-2/feed|group-state|group-state.changed",
      // The new member: approved, the chain, each room, and the conversation as it stands.
      "wake|user/user-2/feed||join-request.approved-self",
      "wake|user/user-2/feed|group-state|group-state.changed",
      "wake|user/user-2/feed|rooms-joined/room-1/1|conversation.created",
      "wake|user/user-2/feed|rooms-joined/room-1/2|room.created",
      "wake|user/user-2/feed|rooms-joined/room-2/1|conversation.created",
      "wake|user/user-2/feed|rooms-joined/room-2/2|room.created",
      "wake|user/user-2/feed|snapshot|conversation.updated",
      "wake|user/user-2/requests||join-request.approved-self",
    ]);
    for (const o of owed.filter(o => !String(o.topic).startsWith("conversation/")))
      expect(o.data).toBe("");
    // Each feed had no seq before: its copies are numbered 1, 2, … in the order
    // of their part.
    expect(
      all(`SELECT seq, type FROM events WHERE topic = 'user/user-2/feed' ORDER BY seq`),
    ).toEqual([
      { seq: 1, type: "join-request.approved-self" },
      { seq: 2, type: "group-state.changed" },
      { seq: 3, type: "conversation.created" },
      { seq: 4, type: "room.created" },
      { seq: 5, type: "conversation.created" },
      { seq: 6, type: "room.created" },
      { seq: 7, type: "conversation.updated" },
    ]);
    expect(one(`SELECT next_seq FROM event_seq WHERE topic = 'user/user-2/feed'`)).toEqual({
      next_seq: 7,
    });
    const at = (topic: string, part: string) => {
      const parts = owed
        .filter(o => o.topic === topic)
        .map(o => String(o.part))
        .sort();
      expect(parts).toContain(part);
      return json(
        one(`SELECT data FROM events WHERE topic = ? AND seq = ?`, topic, parts.indexOf(part) + 1)
          ?.data,
      );
    };
    // Nobody is sent a profile: not the new member, not the others.
    expect(at("user/user-2/feed", "").user_profiles).toBeUndefined();
    expect(at("user/user-2/feed", "")).toMatchObject({
      acceptance_status: "ACCEPTED",
      server_seq: 6,
    });
    // The other members are sent no profile event at all (the old `member.profile` event is gone).
    expect(at("group/g1/admins", "join-request")).toMatchObject({
      user_id: "user-2",
      acceptance_status: "ACCEPTED",
      requested_by: null,
      server_seq: 6,
    });
    // The membership itself stays the group topic's event: members learn the new member.
    expect(all(`SELECT type FROM events WHERE topic = 'conversation/g1'`).map(e => e.type)).toEqual(
      ["join-request.approved"],
    );
    expect(at("user/M/feed", "group-state")).toEqual({ conversation_id: "g1", seq: 1 });
    // The snapshot: the conversation as it stands, everyone in it — the
    // invitee among them, never one who left.
    const snapshot = at("user/user-2/feed", "snapshot");
    expect(snapshot).toMatchObject({ conversation_id: "g1", server_seq: 6 });
    expect(users(snapshot.participants)).toEqual(["I", "M", "admin-1", "admin-2", "user-2"]);
  });

  test("with no link claims none and announces no chain", () => {
    committed(UNSIGNED);

    expect(requester()?.acceptance_status).toBe("ACCEPTED");
    expect(links()).toHaveLength(1);
    expect(all(`SELECT * FROM fanout_owed WHERE event_type = 'group-state.changed'`)).toEqual([]);
    expect(all(`SELECT * FROM events WHERE type = 'group-state.changed'`)).toEqual([]);
  });

  test("whose link's position another link took since fails at the claim, and writes nothing", () => {
    db.exec(`INSERT INTO group_state_links (conversation_id, seq, link_blob, author_user_id, author_sig, created_at)
             VALUES ('g1', 1, 'theirs', 'admin-2', 'sig-1', 't')`);

    const r = run(SIGNED);

    const claim = SIGNED.findIndex(o => o.sql.includes("INSERT INTO group_state_links"));
    expect(r).toEqual({ failedAt: claim, constraint: true });
    expect(requester()?.acceptance_status).toBe("PENDING");
    expect(all(`SELECT * FROM idempotency_log`)).toEqual([]);
    expect(roomRows()).toEqual([]);
    expect(all(`SELECT * FROM events`)).toEqual([]);
  });

  test("sent again over the first, fails whole at its record", () => {
    committed(SIGNED);

    const again = run(SIGNED);

    const record = SIGNED.findIndex(o => o.sql.includes("INSERT INTO idempotency_log"));
    expect(again).toEqual({ failedAt: record, constraint: true });
    expect(links()).toHaveLength(2);
  });
});

// The signed approval's commit also holds its link to adding nobody who
// is a current, accepted member. A request no longer pending is named first
// (`not_pending`, never `link_adds_current_member`): "approved already" below is a
// requester whom the link would add as a current member, and the client must not
// sign that approval again.
describe("an approval of anything but a current pending join request writes its refusal and nothing else", () => {
  test.each([
    [
      "approved already",
      `UPDATE conversation_participants SET acceptance_status = 'ACCEPTED', requested_by = NULL WHERE user_id = 'user-2'`,
    ],
    [
      "withdrawn by the requester",
      `UPDATE conversation_participants SET left_at = 'w' WHERE user_id = 'user-2'`,
    ],
    [
      "declined",
      `UPDATE conversation_participants SET acceptance_status = 'DECLINED', left_at = 'd' WHERE user_id = 'user-2'`,
    ],
    [
      "an invitation, the invitee's to accept",
      `UPDATE conversation_participants SET requested_by = NULL, invited_by = 'admin-1' WHERE user_id = 'user-2'`,
    ],
  ])("%s", (_, state) => {
    db.exec(state);
    const before = requester();

    committed(SIGNED);

    expect(requester()).toEqual(before);
    const rec = one(`SELECT applied, server_seq, answer FROM idempotency_log`);
    expect(rec).toMatchObject({ applied: 0, server_seq: null });
    expect(json(rec?.answer)).toMatchObject({
      error: { code: "CONFLICT", details: { reason: "not_pending" } },
    });
    nothingWritten();
  });
});

// The approver's right and a free seat, judged in the commit.
describe("the approver's right and the group's seats, held in the commit", () => {
  const recorded = () =>
    one(`SELECT applied, answer FROM idempotency_log`) as { applied: number; answer: string };

  test("an admin demoted before the commit approves nobody, refused not_an_admin", () => {
    db.exec(
      `UPDATE conversation_participants SET role = 'MEMBER' WHERE user_id = 'admin-1' AND conversation_id = 'g1'`,
    );

    committed(UNSIGNED);

    expect(requester()).toMatchObject({ acceptance_status: "PENDING" });
    expect(recorded().applied).toBe(0);
    expect(json(recorded().answer)).toMatchObject({
      error: { code: "AUTH_FORBIDDEN", details: { reason: "not_an_admin" } },
    });
  });

  test("a Free group with five accepted members takes no sixth, refused group_full", () => {
    db.exec(`INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
             VALUES ('g1:A1', 'g1', 'A1', 'MEMBER', 't', 'ACCEPTED'), ('g1:A2', 'g1', 'A2', 'MEMBER', 't', 'ACCEPTED')`);

    committed(UNSIGNED);

    expect(requester()).toMatchObject({ acceptance_status: "PENDING" });
    expect(roomRows()).toEqual([]);
    expect(json(recorded().answer)).toMatchObject({
      error: { code: "TIER_GATE", details: { reason: "group_full" } },
    });
  });

  test("the fifth seat is taken", () => {
    db.exec(`INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
             VALUES ('g1:A1', 'g1', 'A1', 'MEMBER', 't', 'ACCEPTED')`);

    committed(UNSIGNED);

    expect(requester()).toMatchObject({ acceptance_status: "ACCEPTED" });
  });
});

// A paid creator's public group holds up to 1024 accepted
// members, held in the approval's commit beside the plan's cap.
describe("a public group's ceiling, held in the approval's commit", () => {
  const PAID = VECTORS["approve user-2 unsigned in a paid group"];
  const recorded = () =>
    one(`SELECT applied, answer FROM idempotency_log`) as { applied: number; answer: string };
  /** Accepted members until the group holds `n` (admin-1, admin-2 and M are three). */
  const fillTo = (n: number) =>
    db.exec(`WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ${n - 3})
             INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
             SELECT 'g1:F' || i, 'g1', 'F' || i, 'MEMBER', 't', 'ACCEPTED' FROM k`);

  test("past five is no matter for a paid group: the 1024th is approved", () => {
    fillTo(1023);

    committed(PAID);

    expect(requester()).toMatchObject({ acceptance_status: "ACCEPTED" });
  });

  test("1024 accepted: nobody approved, refused group_max_members, the request still open", () => {
    fillTo(1024);

    committed(PAID);

    expect(requester()).toMatchObject({ acceptance_status: "PENDING" });
    expect(roomRows()).toEqual([]);
    expect(json(recorded().answer)).toMatchObject({
      error: { code: "CONFLICT", details: { reason: "group_max_members" } },
    });
  });

  test("a Free creator's group past both is refused by the plan's name first", () => {
    fillTo(1024);

    committed(UNSIGNED);

    expect(json(recorded().answer)).toMatchObject({
      error: { code: "TIER_GATE", details: { reason: "group_full" } },
    });
  });
});
