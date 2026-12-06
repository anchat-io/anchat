/**
 * Who may ask about whom — `user.tiers` and `users.reconcile`,
 * EXECUTED.
 *
 * The Go tests hold that oramahost sends the relation statement
 * (tests/vectors/related-users-ops.json) and that users.reconcile sends its
 * tombstone read (tests/vectors/users-reconcile-ops.json); these run them on a
 * real SQLite with db/schema.server.sql, through every row state a relation can
 * be in, and through the statements account-vanish itself commits. The
 * relation is the group's alone: a DM and a person's block have no server
 * row (a contact's tier and vanish travel on its door).
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
const vector = (name: string) =>
  (
    JSON.parse(readFileSync(join(ROOT, "tests", "vectors", name), "utf8")) as Array<{
      sql: string;
      args?: unknown[];
    }>
  )[0];
const RELATED = vector("related-users-ops.json").sql;
const KEY_ACCESS = vector("key-access-ops.json").sql;
const RECONCILE = vector("users-reconcile-ops.json").sql;

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});
afterEach(() => db.close());

type Status = "ACCEPTED" | "PENDING" | "DECLINED" | null;
function row(
  conv: string,
  user: string,
  status: Status,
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
function user(id: string, deleted = false): void {
  db.prepare(
    `INSERT INTO users (user_id, username_tag, is_active, created_at, updated_at, deleted_at)
     VALUES (?, ?, 1, 't', 't', ?)`,
  ).run(id, id.toLowerCase(), deleted ? "2026-10-01T00:00:00.000Z" : null);
}
/** The ids of `ids` that `caller` is related to, as the function sends it. */
const related = (caller: string, ...ids: string[]) =>
  (
    db.prepare(RELATED).all(JSON.stringify(ids), caller, caller) as Array<{
      user_id: string;
    }>
  )
    .map(r => r.user_id)
    .sort();

describe("the relation", () => {
  it("names no DM and no person's block", () => {
    // MUTATION: the DIRECT term or the blocked-account term brought back.
    expect(RELATED).not.toMatch(/DIRECT|user_blocks|conversation_type/);
  });

  it("is the caller itself, and a co-participant, and nobody else", () => {
    row("g-a", "A", "ACCEPTED");
    row("g-a", "B", "ACCEPTED");
    row("g-z", "C", "ACCEPTED");
    row("g-z", "D", "ACCEPTED");
    expect(related("A", "A", "B", "C", "D")).toEqual(["A", "B"]);
    // MUTATION: dropping the participant term answers C and D, or nobody.
    expect(related("A", "C")).toEqual([]);
  });

  it("drops a stranger, and an unknown id, the same way", () => {
    user("S");
    expect(related("A", "S", "nobody")).toEqual([]);
  });

  // The participant term restates KeyAccess against `cand.value`. They must not
  // drift: every row state a relation can be in.
  it("grants the participant relation exactly where KeyAccess does", () => {
    const statuses: Status[] = ["ACCEPTED", "PENDING", "DECLINED", null];
    const cases: Array<[Status, boolean, Status, boolean, number, boolean, string]> = [];
    for (const meStatus of statuses)
      for (const meLeft of [false, true])
        for (const themStatus of statuses)
          for (const themLeft of [false, true])
            for (const themEver of [0, 1])
              // THEM asked to join (or not), and ME's role.
              for (const themAsked of [false, true])
                for (const meRole of ["MEMBER", "ADMIN", "OWNER"])
                  cases.push([meStatus, meLeft, themStatus, themLeft, themEver, themAsked, meRole]);
    let granted = 0;
    let refused = 0;
    for (const [meStatus, meLeft, themStatus, themLeft, themEver, themAsked, meRole] of cases) {
      db.exec("DELETE FROM conversation_participants; DELETE FROM conversations;");
      db.prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
         VALUES ('c', 'GROUP', 'ME', 't', 't')`,
      ).run();
      const ins = db.prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, left_at, ever_member, requested_by)
         VALUES (?, 'c', ?, ?, ?, 't', ?, ?, ?)`,
      );
      ins.run("c:ME", "ME", meRole, meStatus, meLeft ? "t" : null, 0, null);
      ins.run(
        "c:THEM",
        "THEM",
        "MEMBER",
        themStatus,
        themLeft ? "t" : null,
        themEver,
        themAsked ? "THEM" : null,
      );
      const access = db.prepare(KEY_ACCESS).all("ME", "THEM", 0).length > 0;
      const rel = related("ME", "THEM").length > 0;
      const state = { meStatus, meLeft, themStatus, themLeft, themEver, themAsked, meRole };
      // MUTATION: any condition of the participant term changed makes these differ.
      expect({ ...state, rel }).toEqual({ ...state, rel: access });
      if (access) granted++;
      else refused++;
    }
    // Both outcomes were exercised, or the loop proves nothing.
    expect(granted).toBeGreaterThan(50);
    expect(refused).toBeGreaterThan(50);
  });
});

/**
 * A join request is no membership. A plain
 * member may not ask about a pending requester's tier or vanish; the group's
 * accepted owner and admins, who decide on it, may (the requests screen draws its
 * tier badge); a requester may ask about none of the group's members.
 */
describe("a join request and the relation", () => {
  function group(conv = "g-j") {
    row(conv, "owner", "ACCEPTED", false, 0, { role: "OWNER" });
    row(conv, "admin", "ACCEPTED", false, 0, { role: "ADMIN" });
    row(conv, "member", "ACCEPTED");
    row(conv, "R", "PENDING", false, 0, { requestedBy: "R" });
  }

  it("relates a pending requester to the group's admins, and to no plain member", () => {
    group();
    // MUTATION: RequestSeenOnlyByAdminsSQL dropped — a member reads the requester's tier and vanish.
    expect(related("member", "R")).toEqual([]);
    expect(related("admin", "R")).toEqual(["R"]);
    expect(related("owner", "R")).toEqual(["R"]);
    // An invited admin that never accepted is not one that decides.
    row("g-j", "inv-admin", "PENDING", false, 0, { role: "ADMIN" });
    expect(related("inv-admin", "R")).toEqual([]);
  });

  it("relates a requester to none of the group's members, admins included", () => {
    group();
    expect(related("R", "owner", "admin", "member")).toEqual([]);
  });

  it("the vanish of a requester is told to no plain member through users.reconcile", () => {
    group();
    user("R");
    vanish("R");
    // The vanish ended R's row (left_at): it is no open request, and no member.
    expect(reconcile("member", ["R"])).toEqual({ purged: [], dropped: 1 });
    // While the request was open the admin was related; once it is closed by the
    // vanish nobody is (the request's close reached the admins' topic).
    expect(reconcile("admin", ["R"])).toEqual({ purged: [], dropped: 1 });
  });

  it("keeps a pending invitee related to every member, and an admitted requester too", () => {
    group();
    row("g-j", "I", "PENDING");
    expect(related("member", "I")).toEqual(["I"]);
    db.prepare(
      `UPDATE conversation_participants SET acceptance_status = 'ACCEPTED', requested_by = NULL WHERE user_id = 'R'`,
    ).run();
    expect(related("member", "R")).toEqual(["R"]);
  });
});

/**
 * The statements account-vanish commits that touch the relation, as its Go test
 * writes them (tests/vectors/account-vanish-peers-ops.json, which fails when the
 * code stops producing them): the rows' end, bound to the
 * account the vector names (`user-1`) — rebound here to the one that vanishes.
 */
function vanishStatements(): Array<{ sql: string; args: unknown[] }> {
  const ops = JSON.parse(
    readFileSync(join(ROOT, "tests", "vectors", "account-vanish-peers-ops.json"), "utf8"),
  ) as Array<{ sql: string; args: unknown[] }>;
  const wanted = ["UPDATE conversation_participants SET left_at"];
  return wanted.map(fragment => {
    const op = ops.find(o => o.sql.includes(fragment));
    if (!op)
      throw new Error(
        `account-vanish no longer commits ${fragment}: the vanish path must be re-proved`,
      );
    return op;
  });
}
function vanish(id: string): void {
  for (const op of vanishStatements()) {
    db.prepare(op.sql).run(...(op.args.map(a => (a === "user-1" ? id : a)) as never[]));
  }
  db.prepare(
    `UPDATE users SET deleted_at = '2026-10-20T00:00:00.000Z', is_active = 0 WHERE user_id = ?`,
  ).run(id);
}
const reconcile = (caller: string, ids: string[]) => {
  const rel = related(caller, ...ids);
  if (rel.length === 0) return { purged: [], dropped: ids.length };
  const sql = RECONCILE.replace(/IN \([?,]+\)/, `IN (${rel.map(() => "?").join(",")})`);
  const purged = (db.prepare(sql).all(...rel) as Array<{ user_id: string }>).map(r => r.user_id);
  return { purged: purged.sort(), dropped: ids.length - rel.length };
};

describe("the vanish path keeps working", () => {
  it("tells a peer who was offline through the vanish — a group's — and not a live peer or a stranger", () => {
    user("PEER");
    user("MATE");
    user("LIVE");
    user("STRANGER");
    row("g-0", "ME", "ACCEPTED");
    row("g-0", "PEER", "ACCEPTED");
    row("g-1", "ME", "ACCEPTED");
    row("g-1", "MATE", "ACCEPTED");
    row("g-3", "ME", "ACCEPTED");
    row("g-3", "LIVE", "ACCEPTED");
    // ME is offline for longer than the events log keeps anything. Three vanish.
    vanish("PEER");
    vanish("MATE");
    vanish("STRANGER");
    // MUTATION: a relation read from rows the vanish deletes loses PEER and MATE.
    // MUTATION: a tombstone read without `deleted_at IS NOT NULL` purges LIVE, a related account still there.
    expect(reconcile("ME", ["PEER", "MATE", "LIVE", "STRANGER"])).toEqual({
      purged: ["MATE", "PEER"],
      dropped: 1,
    });
  });

  it("tells it for a member who had left the group before the vanish", () => {
    user("EX");
    row("g-2", "ME", "ACCEPTED");
    row("g-2", "EX", "ACCEPTED", true);
    vanish("EX");
    expect(reconcile("ME", ["EX"]).purged).toEqual(["EX"]);
  });

  it("does not tell a stranger the vanish of anyone, and says how many it did not answer", () => {
    user("PEER");
    row("g-o", "OTHER", "ACCEPTED");
    row("g-o", "PEER", "ACCEPTED");
    vanish("PEER");
    // MUTATION: the old ungated read answers PEER to ME, who shares nothing with it.
    expect(reconcile("ME", ["PEER"])).toEqual({ purged: [], dropped: 1 });
  });
});
