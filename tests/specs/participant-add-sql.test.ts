/**
 * participant.add's commit, EXECUTED.
 *
 * The exact statements serverless/participant-add commits — written to
 * tests/vectors/participant-add-ops.json by its vectors_test.go, which
 * fails when the code stops producing them — run against a real SQLite with
 * db/schema.server.sql, a commit failing as the host fails it: whole.
 *
 * What each case holds is the rule: one statement invites every member named —
 * a new one, a former one, a pending invitee sent again, a requester answered
 * by an invitation — at the conversation's seq, and leaves a current member
 * exactly as they are; the event, each invitee's feed and the push trigger
 * carry the rows the commit wrote and nobody else; a link claims its position
 * or fails the commit there; sent twice, it commits once.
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
      readFileSync(join(ROOT, "tests", "vectors", "participant-add-ops.json"), "utf8"),
    ) as { name: string; ops: Op[] }[]
  ).map(v => [v.name, v.ops]),
);

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, status)
           VALUES ('g1', 'GROUP', 'admin-1', 't', 't', 'ACTIVE');
           INSERT INTO users (user_id, created_at, updated_at)
           VALUES ('admin-1', 't', 't'), ('user-2', 't', 't'), ('user-3', 't', 't'),
                  ('X', 't', 't'), ('M', 't', 't'), ('L', 't', 't'), ('P', 't', 't'),
                  ('R', 't', 't'), ('Q', 't', 't');
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, server_seq)
           VALUES ('g1:admin-1', 'g1', 'admin-1', 'OWNER', 't', 'ACCEPTED', 1),
                  ('g1:M', 'g1', 'M', 'ADMIN', 'tm', 'ACCEPTED', 2);
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status, server_seq)
           VALUES ('g1:L', 'g1', 'L', 'MEMBER', 'tl', 'gone', 'ACCEPTED', 3);
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, invited_by, requested_by, server_seq)
           VALUES ('g1:P', 'g1', 'P', 'MEMBER', 'tp', 'PENDING', 'admin-1', NULL, 4),
                  ('p-R', 'g1', 'R', 'MEMBER', 'tr', 'PENDING', NULL, 'R', 5),
                  -- Another invitee of an earlier admission, still pending: not this one's.
                  ('g1:Q', 'g1', 'Q', 'MEMBER', 'tq', 'PENDING', 'admin-1', NULL, 6);
           INSERT INTO group_state_links (conversation_id, seq, link_blob, author_user_id, author_sig, created_at)
           VALUES ('g1', 0, 'genesis', 'admin-1', 'sig-0', 't');
           INSERT INTO event_seq (topic, next_seq) VALUES ('conversation/g1', 6);`);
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
const SIGNED = VECTORS["add user-3 user-2 signed"];
const EVERYONE = VECTORS["add X M L P R"];
const rows = () =>
  Object.fromEntries(
    all(`SELECT user_id, participant_id, role, acceptance_status, left_at, invited_by, requested_by, server_seq,
                ever_member, joined_at
         FROM conversation_participants WHERE conversation_id = 'g1'`).map(r => [r.user_id, r]),
  );
const users = (v: unknown) => ((v as Record<string, unknown>[]) ?? []).map(p => p.user_id).sort();

describe("an admission naming everyone a group row can be", () => {
  test("invites each in one statement at the conversation's seq, and leaves a current member as they are", () => {
    const before = rows();

    committed(EVERYONE);

    const after = rows();
    // A current member named again: untouched — not PENDING, not re-stamped.
    expect(after.M).toEqual(before.M);
    expect(after.X).toMatchObject({
      participant_id: "g1:X",
      acceptance_status: "PENDING",
      invited_by: "admin-1",
      requested_by: null,
      server_seq: 7,
    });
    // A former member: invited again, and that they were one remembered.
    expect(after.L).toMatchObject({
      acceptance_status: "PENDING",
      left_at: null,
      invited_by: "admin-1",
      server_seq: 7,
      ever_member: 1,
    });
    expect(after.P).toMatchObject({
      acceptance_status: "PENDING",
      invited_by: "admin-1",
      server_seq: 7,
    });
    // A requester answered by an invitation: never both.
    expect(after.R).toMatchObject({
      participant_id: "p-R",
      invited_by: "admin-1",
      requested_by: null,
      server_seq: 7,
    });
    expect(after.Q).toEqual(before.Q);
    expect(
      EVERYONE.filter(o => o.sql.includes("INSERT INTO conversation_participants")),
    ).toHaveLength(1);
    expect(json(one(`SELECT answer FROM idempotency_log`)?.answer)).toEqual({
      result: { added: ["X", "M", "L", "P", "R"], skipped_count: 0, server_seq: 7 },
    });
  });

  test("announces the rows it wrote, and owes each of those invitees — and only them — the conversation and the push", () => {
    committed(EVERYONE);

    const ev = all(`SELECT seq, type, data FROM events WHERE topic = 'conversation/g1'`);
    expect(ev.map(e => [e.seq, e.type])).toEqual([[7, "participants.added"]]);
    const added = json(ev[0].data);
    expect(added.server_seq).toBe(7);
    expect(users(added.participants)).toEqual(["L", "P", "R", "X"]);
    // No profile rides an event: a name reaches a device as a pulled, encrypted blob.
    expect(added.user_profiles).toBeUndefined();

    // Each invitee's copy is appended in the commit; the row it leaves owed is
    // the wake sent after it. The push trigger stays owed as it was.
    expect(
      all(`SELECT part, topic, kind, event_type, data FROM fanout_owed WHERE part = '#home'`),
    ).toEqual([
      {
        part: "#home",
        topic: "conversation/g1",
        kind: "wake",
        event_type: "participants.added",
        data: "",
      },
    ]);
    const owed = all(
      `SELECT topic, kind, event_type, data FROM fanout_owed WHERE part != '#home' ORDER BY kind, topic`,
    );
    expect(owed.map(o => `${o.kind}|${o.topic}|${o.event_type}`)).toEqual([
      "publish|requests:invite|participants.added",
      "wake|user/L/feed|conversation.created",
      "wake|user/P/feed|conversation.created",
      "wake|user/R/feed|conversation.created",
      "wake|user/X/feed|conversation.created",
    ]);
    expect(owed.filter(o => o.kind === "wake").map(o => o.data)).toEqual(["", "", "", ""]);
    const copies = all(
      `SELECT topic, seq, type, data FROM events WHERE topic LIKE 'user/%' ORDER BY topic`,
    );
    expect(copies.map(c => `${c.topic}|${c.seq}|${c.type}`)).toEqual([
      "user/L/feed|1|conversation.created",
      "user/P/feed|1|conversation.created",
      "user/R/feed|1|conversation.created",
      "user/X/feed|1|conversation.created",
    ]);
    const created = json(copies[3].data);
    expect(created).toMatchObject({ conversation_id: "g1", server_seq: 7 });
    // The group's accepted members and this admission's invitees — never
    // another admission's pending invitee, never one who left.
    expect(users(created.participants)).toEqual(["L", "M", "P", "R", "X", "admin-1"]);
    // No profile rides an event: a name reaches a device as a pulled, encrypted blob.
    expect(created.user_profiles).toBeUndefined();
    // The trigger as invitation-push-handler parses it: a seq fresh for this
    // admission, the invitees it wrote, the inviter.
    const push = json(owed[0].data);
    expect(push).toMatchObject({
      kind: "event",
      topic: "requests:invite",
      data: {
        seq: 7,
        type: "participants.added",
        ids: { conversation_id: "g1" },
        extra: { inviter_user_id: "admin-1" },
      },
    });
    const extra = (push.data as Record<string, Record<string, unknown>>).extra;
    expect([...(extra.added_user_ids as string[])].sort()).toEqual(["L", "P", "R", "X"]);
  });

  test("naming only current members changes nobody and owes nobody", () => {
    db.exec(`UPDATE conversation_participants SET acceptance_status = 'ACCEPTED', left_at = NULL, invited_by = NULL, requested_by = NULL
             WHERE user_id IN ('L', 'P', 'R');
             INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, server_seq)
             VALUES ('g1:X', 'g1', 'X', 'MEMBER', 't', NULL, 1)`);
    const before = rows();

    committed(EVERYONE);

    expect(rows()).toEqual(before);
    // No invitee's copy and no push: only the conversation's own wake, for the
    // participants.added the commit appended there.
    expect(all(`SELECT part, topic, kind FROM fanout_owed`)).toEqual([
      { part: "#home", topic: "conversation/g1", kind: "wake" },
    ]);
  });

  test("whose participant_id another row holds fails at the change, and writes nothing", () => {
    db.exec(`INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
             VALUES ('g1:X', 'other', 'SOMEONE', 'MEMBER', 't', 'ACCEPTED')`);
    const before = rows();

    const r = run(EVERYONE);

    const record = EVERYONE.findIndex(o => o.sql.includes("INSERT INTO idempotency_log"));
    expect("failedAt" in r && r.constraint).toBe(true);
    expect("failedAt" in r && r.failedAt).toBe(record + 1);
    expect(rows()).toEqual(before);
    expect(all(`SELECT * FROM idempotency_log`)).toEqual([]);
  });
});

describe("a signed admission", () => {
  test("claims its link with the invitations, and owes every accepted member the chain's move", () => {
    committed(SIGNED);

    expect(all(`SELECT seq FROM group_state_links ORDER BY seq`)).toEqual([{ seq: 0 }, { seq: 1 }]);
    expect(rows()["user-2"]).toMatchObject({ acceptance_status: "PENDING", server_seq: 7 });
    expect(
      all(
        `SELECT topic, kind FROM fanout_owed WHERE event_type = 'group-state.changed' ORDER BY topic`,
      ),
    ).toEqual([
      { topic: "user/M/feed", kind: "wake" },
      { topic: "user/admin-1/feed", kind: "wake" },
    ]);
    expect(
      all(`SELECT topic, seq FROM events WHERE type = 'group-state.changed' ORDER BY topic`),
    ).toEqual([
      { topic: "user/M/feed", seq: 1 },
      { topic: "user/admin-1/feed", seq: 1 },
    ]);
  });

  test("whose position another link took since fails at the claim, and writes nothing", () => {
    db.exec(`INSERT INTO group_state_links (conversation_id, seq, link_blob, author_user_id, author_sig, created_at)
             VALUES ('g1', 1, 'theirs', 'M', 'sig-1', 't')`);

    const r = run(SIGNED);

    const claim = SIGNED.findIndex(o => o.sql.includes("INSERT INTO group_state_links"));
    expect(r).toEqual({ failedAt: claim, constraint: true });
    expect(rows()["user-2"]).toBeUndefined();
    expect(all(`SELECT * FROM events`)).toEqual([]);
  });

  test("sent again over the first, fails whole at its record", () => {
    committed(SIGNED);

    const again = run(SIGNED);

    const record = SIGNED.findIndex(o => o.sql.includes("INSERT INTO idempotency_log"));
    expect(again).toEqual({ failedAt: record, constraint: true });
    // The home event, the two invitees' conversation and the two members'
    // chain move, once.
    expect(all(`SELECT topic, type FROM events ORDER BY topic`)).toEqual([
      { topic: "conversation/g1", type: "participants.added" },
      { topic: "user/M/feed", type: "group-state.changed" },
      { topic: "user/admin-1/feed", type: "group-state.changed" },
      { topic: "user/user-2/feed", type: "conversation.created" },
      { topic: "user/user-3/feed", type: "conversation.created" },
    ]);
  });
});

// A re-invitation always starts as a MEMBER, whatever the old row
// held — the old ADMIN of a member who left or was removed no longer comes
// back with the invitation, past the paid-tier rule participant-promote holds.
describe("a re-invitation starts as a MEMBER", () => {
  const setRole = (user: string, role: string) =>
    db.exec(
      `UPDATE conversation_participants SET role = '${role}' WHERE conversation_id = 'g1' AND user_id = '${user}'`,
    );

  test("a former ADMIN — who left or was removed — comes back a MEMBER, and PENDING", () => {
    setRole("L", "ADMIN");

    committed(EVERYONE);

    expect(rows().L).toMatchObject({ role: "MEMBER", acceptance_status: "PENDING", left_at: null });
  });

  test("a pending invitee or requester promoted meanwhile starts over as a MEMBER", () => {
    setRole("P", "ADMIN");
    setRole("R", "ADMIN");

    committed(EVERYONE);

    expect(rows().P).toMatchObject({ role: "MEMBER", acceptance_status: "PENDING" });
    expect(rows().R).toMatchObject({ role: "MEMBER", acceptance_status: "PENDING" });
  });

  test("a never-left ADMIN named again is exactly as they were, and a new row is a MEMBER", () => {
    const before = rows();

    committed(EVERYONE);

    expect(rows().M).toEqual(before.M);
    expect(rows().M).toMatchObject({ role: "ADMIN", acceptance_status: "ACCEPTED" });
    expect(rows().X).toMatchObject({ role: "MEMBER" });
    expect(rows()["admin-1"]).toEqual(before["admin-1"]);
  });

  test("the group's owner by created_by, removed and invited again, is the OWNER", () => {
    db.exec(`UPDATE conversations SET created_by = 'L' WHERE conversation_id = 'g1'`);
    setRole("L", "OWNER");

    committed(EVERYONE);

    expect(rows().L).toMatchObject({ role: "OWNER", acceptance_status: "PENDING" });
  });

  test("an OWNER role that created_by no longer names is stale: the invitation brings back a MEMBER", () => {
    setRole("L", "OWNER");

    committed(EVERYONE);

    expect(rows().L).toMatchObject({ role: "MEMBER", acceptance_status: "PENDING" });
  });
});

/**
 * Who may be invited is decided in the commit. participant-add no
 * longer reads the blocks before it commits, so a block that landed after the
 * point where it used to read is just a row the commit finds. Each case
 * commits the block first, then runs the exact statements: the invitee who
 * blocked the group or the admin is not written, not announced, not pushed to
 * and not named in the answer — and a signed admission, whose link names every
 * member, writes no link and no member at all.
 */
// Who may be invited is judged in the commit. That is the
// invitee's block of THE GROUP alone: a person's block of the admin is the
// invitee's own account record, which its device answers.
describe("an invitee who blocked the group", () => {
  const groupBlock = (user: string) =>
    db
      .prepare(
        `INSERT INTO group_blocks (user_id, conversation_id, blocked_at, server_seq)
         VALUES (?, 'g1', 't', 1)`,
      )
      .run(user);
  const answer = () => json(one(`SELECT answer FROM idempotency_log`).answer);

  const nothingWritten = () => {
    expect(all(`SELECT * FROM events`)).toEqual([]);
    expect(all(`SELECT * FROM fanout_owed`)).toEqual([]);
    // The conversation's seq is not spent on an admission that did not happen.
    expect(one(`SELECT next_seq FROM event_seq WHERE topic = 'conversation/g1'`)).toEqual({
      next_seq: 6,
    });
    expect(one(`SELECT applied, server_seq FROM idempotency_log`)).toEqual({
      applied: 0,
      server_seq: null,
    });
  };

  test("the admission reads no person's block", () => {
    // MUTATION: the user_blocks term brought back into the invitee predicate.
    for (const op of [...EVERYONE, ...SIGNED]) expect(op.sql).not.toMatch(/user_blocks/);
  });

  test("an unsigned admission skips the one who blocked the group, and says so by count only", () => {
    groupBlock("X");
    const before = rows();

    committed(EVERYONE);

    const after = rows();
    expect(after.X).toBeUndefined();
    expect(after.L).toMatchObject({ acceptance_status: "PENDING", server_seq: 7 });
    expect(after.P).toMatchObject({ acceptance_status: "PENDING", server_seq: 7 });
    expect(after.R).toMatchObject({ invited_by: "admin-1", server_seq: 7 });
    expect(after.M).toEqual(before.M);
    expect(answer()).toEqual({
      result: { added: ["M", "L", "P", "R"], skipped_count: 1, server_seq: 7 },
    });
    // Announced, copied and pushed for the rows written, and not for X.
    const ev = all(`SELECT data FROM events WHERE topic = 'conversation/g1'`);
    expect(users(json(ev[0].data).participants)).toEqual(["L", "P", "R"]);
    expect(all(`SELECT topic FROM events WHERE topic = 'user/X/feed'`)).toEqual([]);
    expect(all(`SELECT topic FROM fanout_owed WHERE topic = 'user/X/feed'`)).toEqual([]);
    const push = json(one(`SELECT data FROM fanout_owed WHERE kind = 'publish'`).data);
    const extra = (push.data as Record<string, Record<string, unknown>>).extra;
    expect([...(extra.added_user_ids as string[])].sort()).toEqual(["L", "P", "R"]);
  });

  test("one who blocked THIS group is skipped, and a former member's row is left as it was", () => {
    groupBlock("L");

    committed(EVERYONE);

    const after = rows();
    expect(after.L).toMatchObject({ acceptance_status: "ACCEPTED", left_at: "gone" });
    expect(after.P).toMatchObject({ acceptance_status: "PENDING", server_seq: 7 });
    expect(answer().result).toMatchObject({ skipped_count: 1 });
  });

  test("a block of the same person on another group does not count", () => {
    db.exec(
      `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, status)
       VALUES ('other', 'GROUP', 'x', 't', 't', 'ACTIVE')`,
    );
    db.prepare(
      `INSERT INTO group_blocks (user_id, conversation_id, blocked_at, server_seq)
       VALUES ('X', 'other', 't', 1)`,
    ).run();

    committed(EVERYONE);

    expect(rows().X).toMatchObject({ acceptance_status: "PENDING" });
    expect(answer().result).toMatchObject({ skipped_count: 0 });
  });

  test("everyone blocked: refused, nothing written, and told apart from a signed refusal", () => {
    for (const u of ["X", "M", "L", "P", "R"]) groupBlock(u);
    const before = rows();

    committed(EVERYONE);

    expect(rows()).toEqual(before);
    nothingWritten();
    expect(answer()).toMatchObject({
      result: null,
      error: { code: "USER_BLOCKED", details: { reason: "all_invitees_blocked" } },
    });
  });

  test("a signed admission with one invitee who blocked the group writes no link and no member", () => {
    groupBlock("user-3");

    committed(SIGNED);

    // The chain keeps its genesis and nothing attests user-2 or user-3.
    expect(all(`SELECT seq FROM group_state_links ORDER BY seq`)).toEqual([{ seq: 0 }]);
    expect(rows()["user-2"]).toBeUndefined();
    expect(rows()["user-3"]).toBeUndefined();
    nothingWritten();
    const refusal = answer();
    expect(refusal).toMatchObject({
      result: null,
      error: { code: "USER_BLOCKED", details: { reason: "some_invitee_blocked" } },
    });
    expect(JSON.stringify(refusal)).not.toMatch(/user-3|user-2/);
  });

  test("the same, for the other invitee", () => {
    groupBlock("user-2");

    committed(SIGNED);

    expect(all(`SELECT seq FROM group_state_links ORDER BY seq`)).toEqual([{ seq: 0 }]);
    expect(rows()["user-3"]).toBeUndefined();
    nothingWritten();
  });

  test("a signed admission nobody blocked still claims its link and invites both, at one seq", () => {
    committed(SIGNED);

    expect(all(`SELECT seq FROM group_state_links ORDER BY seq`)).toEqual([{ seq: 0 }, { seq: 1 }]);
    expect(rows()["user-2"]).toMatchObject({ server_seq: 7 });
    expect(rows()["user-3"]).toMatchObject({ server_seq: 7 });
    // The answer names the link it committed, stored in the record.
    expect(answer()).toEqual({
      result: {
        added: ["user-3", "user-2"],
        skipped_count: 0,
        server_seq: 7,
        group_state_link: { seq: 1, author_sig_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
      },
    });
  });

  test("a refused signed admission sent again is answered from its record, and still writes nothing", () => {
    groupBlock("user-3");
    committed(SIGNED);

    const again = run(SIGNED);

    const record = SIGNED.findIndex(o => o.sql.includes("INSERT INTO idempotency_log"));
    expect(again).toEqual({ failedAt: record, constraint: true });
    expect(all(`SELECT * FROM events`)).toEqual([]);
  });
});

/**
 * A signed admission's link adds only whom the commit admits. The
 * upsert leaves a current, accepted member as they are; a link that lists one as
 * ADDED by this admission is refused whole, by name (`link_adds_current_member`),
 * in the commit — so a member who accepts between the function's reads and the
 * commit (set here before the commit runs) is seen. A link adding only the
 * newcomer commits, and the current member's row is untouched.
 */
describe("the link adds only whom the commit admits", () => {
  const ONLY_USER_3 = VECTORS["add user-3 user-2 signed, the link adds user-3"];
  const answer = () => json(one(`SELECT answer FROM idempotency_log`).answer);
  const acceptUser2 = () =>
    db
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, server_seq)
         VALUES ('g1:user-2', 'g1', 'user-2', 'MEMBER', 't2', 'ACCEPTED', 6)`,
      )
      .run();

  test("a link adding a current member is refused whole: no link, no invitation, no event", () => {
    acceptUser2();
    const before = rows()["user-2"];

    committed(SIGNED);

    expect(all(`SELECT seq FROM group_state_links ORDER BY seq`)).toEqual([{ seq: 0 }]);
    expect(rows()["user-3"]).toBeUndefined();
    expect(rows()["user-2"]).toEqual(before);
    expect(all(`SELECT * FROM events`)).toEqual([]);
    expect(all(`SELECT * FROM fanout_owed`)).toEqual([]);
    expect(one(`SELECT applied, server_seq FROM idempotency_log`)).toEqual({
      applied: 0,
      server_seq: null,
    });
    expect(answer()).toMatchObject({
      result: null,
      error: {
        code: "CONFLICT",
        retryable: false,
        details: { reason: "link_adds_current_member" },
      },
    });
  });

  test("the same link with user-2 still a pending invitee commits: the refusal is the member's, not the name's", () => {
    db.prepare(
      `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, invited_by, server_seq)
       VALUES ('g1:user-2', 'g1', 'user-2', 'MEMBER', 't2', 'PENDING', 'admin-1', 6)`,
    ).run();

    committed(SIGNED);

    expect(all(`SELECT seq FROM group_state_links ORDER BY seq`)).toEqual([{ seq: 0 }, { seq: 1 }]);
    expect(rows()["user-3"]).toMatchObject({ acceptance_status: "PENDING", server_seq: 7 });
  });

  test("a link adding only the newcomer commits, and the current member is left as they are", () => {
    acceptUser2();
    const before = rows()["user-2"];

    committed(ONLY_USER_3);

    expect(all(`SELECT seq FROM group_state_links ORDER BY seq`)).toEqual([{ seq: 0 }, { seq: 1 }]);
    expect(rows()["user-2"]).toEqual(before);
    expect(rows()["user-3"]).toMatchObject({ acceptance_status: "PENDING", server_seq: 7 });
    expect(one(`SELECT applied FROM idempotency_log`)).toEqual({ applied: 1 });
  });

  test("a former member the link adds is invited: only a CURRENT accepted member refuses it", () => {
    db.prepare(
      `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status, server_seq)
       VALUES ('g1:user-2', 'g1', 'user-2', 'MEMBER', 't2', 'gone', 'ACCEPTED', 6)`,
    ).run();

    committed(SIGNED);

    expect(all(`SELECT seq FROM group_state_links ORDER BY seq`)).toEqual([{ seq: 0 }, { seq: 1 }]);
    expect(rows()["user-2"]).toMatchObject({ acceptance_status: "PENDING", left_at: null });
  });
});

/**
 * A banned person is never invited. The admission is refused whole,
 * BY NAME and to the admin (USER_BANNED_FROM_GROUP) — a ban is the group's fact,
 * unlike a block, which is its owner's to keep private — and decided in the
 * commit, so a ban that landed after the early reads is still seen. A block's
 * refusal keeps its own words when no one is banned.
 */
describe("an invitee the group bans", () => {
  const ban = (user: string) =>
    db.prepare(`INSERT INTO group_bans VALUES ('g1', ?, 'admin-1', 1, 1)`).run(user);
  const answer = () => json(one(`SELECT answer FROM idempotency_log`).answer);
  const nothingWritten = () => {
    expect(all(`SELECT * FROM events`)).toEqual([]);
    expect(all(`SELECT * FROM fanout_owed`)).toEqual([]);
    expect(one(`SELECT applied, server_seq FROM idempotency_log`)).toEqual({
      applied: 0,
      server_seq: null,
    });
  };

  test("an unsigned admission naming one banned person is refused whole, by name, and writes no member", () => {
    ban("X");
    const before = rows();

    committed(EVERYONE);

    expect(rows()).toEqual(before);
    nothingWritten();
    expect(answer()).toMatchObject({
      result: null,
      error: { code: "USER_BANNED_FROM_GROUP", details: { reason: "invitee_banned" } },
    });
    // It names no one: the admin reads their own ban list.
    expect(JSON.stringify(answer())).not.toMatch(/"X"/);
  });

  test("a signed admission with one banned person writes no link and no member", () => {
    ban("user-3");

    committed(SIGNED);

    expect(all(`SELECT seq FROM group_state_links ORDER BY seq`)).toEqual([{ seq: 0 }]);
    expect(rows()["user-2"]).toBeUndefined();
    expect(rows()["user-3"]).toBeUndefined();
    nothingWritten();
    expect(answer()).toMatchObject({ error: { code: "USER_BANNED_FROM_GROUP" } });
  });

  test("a ban in another group, or of another person, changes nothing", () => {
    db.prepare(`INSERT INTO group_bans VALUES ('g2', 'X', 'admin-1', 1, 1)`).run();
    db.prepare(`INSERT INTO group_bans VALUES ('g1', 'someone-else', 'admin-1', 1, 1)`).run();

    committed(EVERYONE);

    expect(rows().X).toMatchObject({ acceptance_status: "PENDING" });
  });

  test("a block's refusal keeps its words when nobody is banned", () => {
    for (const u of ["X", "M", "L", "P", "R"])
      db.prepare(
        `INSERT INTO group_blocks (user_id, conversation_id, blocked_at, server_seq) VALUES (?, 'g1', 't', 1)`,
      ).run(u);

    committed(EVERYONE);

    expect(answer()).toMatchObject({
      error: { code: "USER_BLOCKED", details: { reason: "all_invitees_blocked" } },
    });
  });
});

// The admin's right and a Free group's seats are judged in
// the commit, read as it starts — never only before it.
describe("the admin's right and the group's seats, held in the commit", () => {
  const recorded = () =>
    one(`SELECT applied, answer FROM idempotency_log`) as { applied: number; answer: string };

  test("an admin demoted before the commit invites nobody, refused not_an_admin", () => {
    db.exec(`UPDATE conversation_participants SET role = 'MEMBER' WHERE user_id = 'admin-1'`);
    const before = rows();

    committed(EVERYONE);

    expect(rows()).toEqual(before);
    expect(recorded().applied).toBe(0);
    expect(json(recorded().answer)).toMatchObject({
      error: { code: "AUTH_FORBIDDEN", details: { reason: "not_an_admin" } },
    });
  });

  test("a Free group whose accepted members and the new seats pass five is refused group_full", () => {
    db.exec(`INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
             VALUES ('g1:A1', 'g1', 'A1', 'MEMBER', 't', 'ACCEPTED'), ('g1:A2', 'g1', 'A2', 'MEMBER', 't', 'ACCEPTED')`);
    const before = rows();

    // Four accepted (admin-1, M) and two new seats (X, L): six.
    committed(EVERYONE);

    expect(rows()).toEqual(before);
    expect(json(recorded().answer)).toMatchObject({
      error: { code: "TIER_GATE", details: { reason: "group_full" } },
    });
  });

  test("pending invitations take no seat: three accepted and two new fit", () => {
    db.exec(`INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
             VALUES ('g1:A1', 'g1', 'A1', 'MEMBER', 't', 'ACCEPTED')`);

    committed(EVERYONE);

    expect(recorded().applied).toBe(1);
    expect(rows().X).toMatchObject({ acceptance_status: "PENDING" });
  });
});

// A paid creator's public group holds up to 1024 accepted
// members. The admission's new seats (X and L; P and R are pending already, M
// accepted) are held to it in the commit, beside the plan's cap.
describe("a paid group's ceiling, held in the admission's commit", () => {
  const PAID = VECTORS["add X M L P R to a paid group"];
  const recorded = () =>
    one(`SELECT applied, answer FROM idempotency_log`) as { applied: number; answer: string };
  /** Accepted members until the group holds `n` (admin-1 and M are two). */
  const fillTo = (n: number) =>
    db.exec(`WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ${n - 2})
             INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
             SELECT 'g1:F' || i, 'g1', 'F' || i, 'MEMBER', 't', 'ACCEPTED' FROM k`);

  test("past five is no matter for a paid group: 1022 accepted and two new fit", () => {
    fillTo(1022);

    committed(PAID);

    expect(recorded().applied).toBe(1);
    expect(rows().X).toMatchObject({ acceptance_status: "PENDING" });
  });

  test("1023 accepted and two new pass 1024: nobody invited, refused group_max_members", () => {
    fillTo(1023);
    const before = rows();

    committed(PAID);

    expect(rows()).toEqual(before);
    expect(recorded().applied).toBe(0);
    expect(json(recorded().answer)).toMatchObject({
      error: { code: "CONFLICT", details: { reason: "group_max_members" } },
    });
  });
});
