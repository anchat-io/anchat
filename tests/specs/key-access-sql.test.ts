/**
 * Who may fetch an account's keys, EXECUTED.
 *
 * `roster.chain`, `roster.fetch` and `prekeys.fetch` answer only the account
 * itself or a caller sharing a conversation with it. The Go tests hold that
 * `KeyAccess` sends this statement (tests/vectors/key-access-ops.json); these
 * run it on a real SQLite with db/schema.server.sql, through every row state a
 * relationship can be in. Every conversation here is a group: a DM
 * has no server row, and a contact reads keys on its door.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
const [ACCESS] = JSON.parse(
  readFileSync(join(ROOT, "tests", "vectors", "key-access-ops.json"), "utf8"),
) as Array<{ kind: "query"; sql: string }>;

const [AMONG] = JSON.parse(
  readFileSync(join(ROOT, "tests", "vectors", "key-access-among-ops.json"), "utf8"),
) as Array<{ kind: "query"; sql: string }>;

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});
afterEach(() => db.close());

function row(
  conv: string,
  user: string,
  status: "ACCEPTED" | "PENDING" | "DECLINED" | null,
  left = false,
  everMember = 0,
  opts: { role?: "OWNER" | "ADMIN" | "MEMBER"; requestedBy?: string | null } = {},
): void {
  db.prepare(
    `INSERT OR IGNORE INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
     VALUES (?, 'GROUP', 'x', 't', 't')`,
  ).run(conv);
  db.prepare(
    `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, left_at, ever_member, requested_by)
     VALUES (?, ?, ?, ?, ?, 't', ?, ?, ?)`,
  ).run(
    `${conv}:${user}`,
    conv,
    user,
    opts.role ?? "MEMBER",
    status,
    left ? "t" : null,
    everMember,
    opts.requestedBy ?? null,
  );
}
/** Fetching keys (flag 0) — and, for `username.verify`, the same statement with the verifying flag (1). */
const may = (caller: string, target: string) =>
  db.prepare(ACCESS.sql).all(caller, target, 0).length > 0;
const mayVerify = (caller: string, target: string) =>
  db.prepare(ACCESS.sql).all(caller, target, 1).length > 0;

it("names no DM and no person's block (the server holds neither)", () => {
  // MUTATION: a DIRECT term or the user_blocks clause brought back.
  for (const sql of [ACCESS.sql, AMONG.sql]) {
    expect(sql).not.toMatch(/DIRECT|user_blocks|conversation_type/);
  }
});

it("lets two members of one conversation fetch each other, and nobody else", () => {
  row("g-a", "A", "ACCEPTED");
  row("g-a", "B", "ACCEPTED");
  // C is in a conversation of its own, with D.
  row("g-z", "C", "ACCEPTED");
  row("g-z", "D", "ACCEPTED");
  expect(may("A", "B")).toBe(true);
  expect(may("B", "A")).toBe(true);
  // MUTATION: dropping the join on the conversation lets any member reach anyone.
  expect(may("A", "C")).toBe(false);
  expect(may("C", "A")).toBe(false);
});

it("never lets a group invitee or a join requester fetch the members before it is let in", () => {
  row("g-7", "A", "ACCEPTED");
  row("g-7", "B", "PENDING");
  // MUTATION: a PENDING caller fetches a whole group it asked into.
  expect(may("B", "A")).toBe(false);
});

// A requester shows itself to the
// people it asks. A JOIN request's requester reaches the group's OWNER and ADMIN accounts — and
// only them — while its request is pending, and the admins reach the pending
// requester (the PENDING-target term). It ends by itself with the request.
describe("a pending request and who may fetch whom", () => {
  /** A group g-j: an owner, an admin, a plain member, and R asking to join. */
  function group(conv = "g-j") {
    row(conv, "owner", "ACCEPTED", false, 0, { role: "OWNER" });
    row(conv, "admin", "ACCEPTED", false, 0, { role: "ADMIN" });
    row(conv, "member", "ACCEPTED");
    row(conv, "R", "PENDING", false, 0, { requestedBy: "R" });
  }

  it("join: the requester reaches the owner and the admin while pending", () => {
    group();
    // MUTATION: the requester term dropped — a requester cannot seal a grant to the admins.
    expect(may("R", "owner")).toBe(true);
    expect(may("R", "admin")).toBe(true);
  });

  it("join: the requester reaches no plain member, and no stranger", () => {
    group();
    // MUTATION: the role term dropped — a requester reaches every member of a group it is not in.
    expect(may("R", "member")).toBe(false);
    expect(may("R", "stranger")).toBe(false);
    // A group the requester did not ask: its admin is out of reach.
    row("g-other", "admin2", "ACCEPTED", false, 0, { role: "ADMIN" });
    expect(may("R", "admin2")).toBe(false);
  });

  it("join: the admin fetches the pending requester it must decide on (and the owner)", () => {
    group();
    // The existing PENDING-target term, proved: an admin deciding can verify the handle and fetch the blob.
    expect(may("admin", "R")).toBe(true);
    expect(may("owner", "R")).toBe(true);
    // The relation is the group's: a stranger to the group does not.
    expect(may("stranger", "R")).toBe(false);
  });

  // A requester is no member. Only the
  // admins deciding on it reach it; a plain member reaches nothing of it.
  it("join: a plain member reaches nothing of a pending requester — keys, profile, name", () => {
    group();
    // MUTATION: RequestSeenOnlyByAdminsSQL dropped — every member polls the requester's roster and prekeys.
    expect(may("member", "R")).toBe(false);
    expect(mayVerify("member", "R")).toBe(false);
    // A legacy NULL-status member is a member, not an admin.
    row("g-j", "legacy", null);
    expect(may("legacy", "R")).toBe(false);
  });

  it("join: an admin reaches a requester only while it is an accepted admin of THAT group", () => {
    group();
    // A member of another group, admin there, reaches nothing of R.
    row("g-else", "admin-else", "ACCEPTED", false, 0, { role: "ADMIN" });
    row("g-else", "R", "ACCEPTED");
    // R is a plain member of g-else: its admin reaches R through g-else's membership, not the request.
    expect(may("admin-else", "R")).toBe(true);
    // An invited admin (PENDING, never accepted) is not one that decides.
    row("g-j", "inv-admin", "PENDING", false, 0, { role: "ADMIN" });
    // MUTATION: the accepted term dropped from the admin side.
    expect(may("inv-admin", "R")).toBe(false);
    // Demoted: the former admin is a plain member now.
    db.prepare(
      `UPDATE conversation_participants SET role = 'MEMBER' WHERE conversation_id = 'g-j' AND user_id = 'admin'`,
    ).run();
    // MUTATION: the role term dropped from the admin side.
    expect(may("admin", "R")).toBe(false);
    expect(may("owner", "R")).toBe(true);
    // An admin who left reaches nothing.
    db.prepare(
      `UPDATE conversation_participants SET left_at = 't' WHERE conversation_id = 'g-j' AND user_id = 'owner'`,
    ).run();
    expect(may("owner", "R")).toBe(false);
  });

  it("join: once admitted, the requester is a member every member reaches", () => {
    group();
    db.prepare(
      `UPDATE conversation_participants SET acceptance_status = 'ACCEPTED', requested_by = NULL WHERE user_id = 'R'`,
    ).run();
    expect(may("member", "R")).toBe(true);
  });

  it("join: a former member who asks again is still reached as a former member (ever_member)", () => {
    group();
    db.prepare(`UPDATE conversation_participants SET ever_member = 1 WHERE user_id = 'R'`).run();
    // The departed-member rule, unchanged: its departure's chain head and its
    // history are verified by the members. Stated so it cannot change unseen.
    expect(may("member", "R")).toBe(true);
  });

  it("join: a pending INVITEE is still reached by every member (sender keys go to invitees)", () => {
    group();
    row("g-j", "I", "PENDING");
    // MUTATION: the requester term reading `requested_by IS NOT NULL` alone, or every PENDING row.
    expect(may("member", "I")).toBe(true);
  });

  it("join: a requester that is only INVITED (not asked by itself) does not reach the admins", () => {
    row("g-i", "admin", "ACCEPTED", false, 0, { role: "ADMIN" });
    row("g-i", "I", "PENDING"); // invited: requested_by NULL
    // MUTATION: the requested_by term dropped — an invitation would open the admins to anyone invited.
    expect(may("I", "admin")).toBe(false);
  });

  it("join: it ends with the request — accepted, rejected, withdrawn, left", () => {
    group();
    expect(may("R", "admin")).toBe(true);
    // Accepted: the ordinary member relation applies, which reaches every member.
    db.prepare(
      `UPDATE conversation_participants SET acceptance_status = 'ACCEPTED' WHERE user_id = 'R'`,
    ).run();
    expect(may("R", "admin")).toBe(true);
    expect(may("R", "member")).toBe(true);
    // Rejected (the row is no longer a pending request).
    db.prepare(
      `UPDATE conversation_participants SET acceptance_status = 'DECLINED' WHERE user_id = 'R'`,
    ).run();
    // MUTATION: the PENDING term dropped from the requester branch.
    expect(may("R", "admin")).toBe(false);
    // Withdrawn / left: a pending row with left_at set.
    db.prepare(
      `UPDATE conversation_participants SET acceptance_status = 'PENDING', left_at = 't' WHERE user_id = 'R'`,
    ).run();
    // MUTATION: the left_at term dropped — a withdrawn request keeps the admins open.
    expect(may("R", "admin")).toBe(false);
  });

  it("join: an admin who has left, or is only invited as one, is not reachable", () => {
    group();
    db.prepare(`UPDATE conversation_participants SET left_at = 't' WHERE user_id = 'admin'`).run();
    // MUTATION: the target's left_at term dropped.
    expect(may("R", "admin")).toBe(false);
    expect(may("R", "owner")).toBe(true);
    db.prepare(
      `UPDATE conversation_participants SET left_at = NULL, acceptance_status = 'PENDING' WHERE user_id = 'admin'`,
    ).run();
    // MUTATION: the target's accepted term dropped — an invited admin that never joined.
    expect(may("R", "admin")).toBe(false);
  });

  it("verify: the party DECIDING verifies the requester's name; the party that ASKED verifies nothing of the asked", () => {
    // an admin deciding verifies the requester; the requester verifies no admin.
    group();
    expect(mayVerify("admin", "R")).toBe(true);
    expect(mayVerify("owner", "R")).toBe(true);
    // MUTATION: the verifying flag ignored on the requester branch.
    expect(mayVerify("R", "admin")).toBe(false);
    expect(may("R", "admin")).toBe(true);
  });

  it("verify: once the request is accepted the ordinary relation verifies, both ways", () => {
    row("g-w", "A", "ACCEPTED");
    row("g-w", "B", "ACCEPTED");
    expect(mayVerify("A", "B")).toBe(true);
    expect(mayVerify("B", "A")).toBe(true);
    group();
    db.prepare(
      `UPDATE conversation_participants SET acceptance_status = 'ACCEPTED' WHERE user_id = 'R'`,
    ).run();
    expect(mayVerify("R", "admin")).toBe(true);
    // A group invitee is still verified by the members that invited it (a PENDING target in a group).
    row("g-iv", "admin", "ACCEPTED", false, 0, { role: "ADMIN" });
    row("g-iv", "I", "PENDING");
    expect(mayVerify("admin", "I")).toBe(true);
  });

  it("join: a legacy NULL status on the admin reads as accepted", () => {
    row("g-n", "admin", null, false, 0, { role: "ADMIN" });
    row("g-n", "R", "PENDING", false, 0, { requestedBy: "R" });
    expect(may("R", "admin")).toBe(true);
  });
});

it("keeps a former member fetchable after a re-request moved their row (ever_member)", () => {
  // Left, asked to join again, was rejected: DECLINED now, a member once.
  row("g-8", "A", "ACCEPTED");
  row("g-8", "B", "DECLINED", true, 1);
  // MUTATION: without ever_member the group can no longer verify the chain
  // head B's departure signed, nor open history B wrote.
  expect(may("A", "B")).toBe(true);
});

it("lets a current member fetch one who has LEFT — a chain head, archive history, a vanish", () => {
  row("g-1", "A", "ACCEPTED");
  row("g-1", "B", "ACCEPTED", true);
  // MUTATION: requiring the target to be current breaks every group send after
  // a member signed their own departure.
  expect(may("A", "B")).toBe(true);
  // The one who left is in no conversation with A any more.
  expect(may("B", "A")).toBe(false);
});

it("never through a declined invitation", () => {
  row("g-2", "A", "ACCEPTED");
  row("g-2", "B", "DECLINED");
  // MUTATION: without the DECLINED exclusion, an invitation someone refused
  // keeps their keys open to the whole group.
  expect(may("A", "B")).toBe(false);
});

it("lets members fetch a pending invitee: sender keys are handed to invitees", () => {
  row("g-3", "A", "ACCEPTED");
  row("g-3", "B", "PENDING");
  expect(may("A", "B")).toBe(true);
});

it("reads a legacy NULL status as accepted, on both sides", () => {
  row("g-4", "A", null);
  row("g-4", "B", null);
  expect(may("A", "B")).toBe(true);
});

it("never through an invitation that ended without being accepted", () => {
  // participant-add writes PENDING; a decline or a removal sets left_at only.
  row("g-5", "A", "ACCEPTED");
  row("g-5", "B", "PENDING", true);
  // MUTATION: admitting any non-declined row lets anyone invite a stranger to
  // a group, remove them, and watch them for good.
  expect(may("A", "B")).toBe(false);
});

describe("ever_member through a status change (migration 0106)", () => {
  const [TERM] = JSON.parse(
    readFileSync(join(ROOT, "tests", "vectors", "ever-member-kept.json"), "utf8"),
  ) as Array<{ sql: string }>;
  // A re-request / re-invite upsert, with the term every such writer carries.
  const reRequest = (conv: string, user: string) =>
    db
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, acceptance_status, joined_at)
         VALUES (?, ?, ?, 'PENDING', 't')
         ON CONFLICT(conversation_id, user_id) DO UPDATE SET
           ${TERM.sql},
           acceptance_status = 'PENDING', left_at = NULL`,
      )
      .run(`${conv}:${user}`, conv, user);
  const everMember = (conv: string, user: string) =>
    (
      db
        .prepare(
          `SELECT ever_member AS e FROM conversation_participants WHERE conversation_id = ? AND user_id = ?`,
        )
        .get(conv, user) as { e: number }
    ).e;

  it("remembers a member who left and asked again, never a stranger who only asked", () => {
    row("g-9", "B", "ACCEPTED", true);
    reRequest("g-9", "B");
    // MUTATION: without the term the former member reads as never one.
    expect(everMember("g-9", "B")).toBe(1);
    reRequest("g-9", "C");
    reRequest("g-9", "C");
    expect(everMember("g-9", "C")).toBe(0);
  });
});

// `profile.fetch` gates on KeyAccess over a LIST.
// The list statement is KeyAccess's participant term restated, plus the caller
// itself; it must agree with KeyAccess for every pair, in every row state.
describe("KeyAccessAmong is KeyAccess over a list (profile.fetch)", () => {
  const among = (caller: string, ...ids: string[]) =>
    (db.prepare(AMONG.sql).all(JSON.stringify(ids), caller, caller) as Array<{ user_id: string }>)
      .map(r => r.user_id)
      .sort();

  it("answers the caller itself, and a co-participant, and nobody else", () => {
    row("g-a", "A", "ACCEPTED");
    row("g-a", "B", "ACCEPTED");
    row("g-z", "C", "ACCEPTED");
    row("g-z", "D", "ACCEPTED");
    expect(among("A", "A", "B", "C", "D", "nobody")).toEqual(["A", "B"]);
    // MUTATION: the self term dropped — an owner cannot fetch its own profile.
    expect(among("A", "A")).toEqual(["A"]);
  });

  it("agrees with KeyAccess for every state a relationship can be in", () => {
    // Each case: [callerStatus, targetStatus, callerLeft, targetLeft, targetEverMember, conversation]
    const states: Array<
      [
        "ACCEPTED" | "PENDING" | "DECLINED" | null,
        "ACCEPTED" | "PENDING" | "DECLINED" | null,
        boolean,
        boolean,
        number,
        string,
      ]
    > = [];
    for (const me of ["ACCEPTED", "PENDING", "DECLINED", null] as const)
      for (const them of ["ACCEPTED", "PENDING", "DECLINED", null] as const)
        for (const meLeft of [false, true])
          for (const themLeft of [false, true])
            for (const ever of [0, 1]) states.push([me, them, meLeft, themLeft, ever, "grp-x"]);
    expect(states.length).toBeGreaterThan(100);
    // The join-request relation: the requester's own request and the target's role.
    const requests: Array<[string | null, "OWNER" | "ADMIN" | "MEMBER"]> = [
      [null, "MEMBER"],
      ["me", "MEMBER"],
      ["me", "ADMIN"],
      ["me", "OWNER"],
      ["other", "ADMIN"],
    ];
    for (const [req, role] of requests.slice(1))
      for (const me of ["PENDING", "ACCEPTED"] as const)
        for (const them of ["ACCEPTED", "PENDING", "DECLINED", null] as const)
          for (const meLeft of [false, true])
            for (const themLeft of [false, true])
              states.push([me, them, meLeft, themLeft, 0, `grp-${req}-${role}`]);
    // The other side: the TARGET asked to join, and
    // the caller's role — `rq-<my role>`.
    for (const myRole of ["MEMBER", "ADMIN", "OWNER"])
      for (const me of ["ACCEPTED", "PENDING", null] as const)
        for (const them of ["PENDING", "DECLINED"] as const)
          for (const meLeft of [false, true])
            for (const themLeft of [false, true])
              for (const ever of [0, 1])
                states.push([me, them, meLeft, themLeft, ever, `rq-${myRole}`]);
    for (const [me, them, meLeft, themLeft, ever, conv] of states) {
      db.exec("DELETE FROM conversation_participants; DELETE FROM conversations;");
      // `grp-<requested_by>-<role>`: who asked for the caller's row, and the target's role.
      // `rq-<role>`: the target asked to join, and the caller's role.
      const targetAsked = /(^|-)rq-/.test(conv);
      const parts = conv.split("-");
      const role = parts[parts.length - 1] as "OWNER" | "ADMIN" | "MEMBER";
      const askedBy = targetAsked ? null : parts[1];
      row(conv, "me", me, meLeft, 0, {
        requestedBy: askedBy === "me" ? "me" : null,
        role: targetAsked ? role : "MEMBER",
      });
      row(conv, "them", them, themLeft, ever, {
        role: !targetAsked && ["OWNER", "ADMIN", "MEMBER"].includes(role) ? role : "MEMBER",
        requestedBy: targetAsked ? "them" : null,
      });
      // MUTATION: any term of the participant relation changed in one statement only.
      expect([
        among("me", "them").includes("them"),
        `${me}/${them}/${meLeft}/${themLeft}/${ever}/${conv}`,
      ]).toEqual([may("me", "them"), `${me}/${them}/${meLeft}/${themLeft}/${ever}/${conv}`]);
    }
  });
});
