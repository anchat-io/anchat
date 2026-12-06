/**
 * join-request.admins's two reads, EXECUTED.
 *
 * A join REQUESTER re-reads the group's current admins while its own request is
 * pending (an admin promoted after the request must not be shown a profile the
 * group has not named, and the requester must not be shown to an account that is
 * not one). The statements are written to tests/vectors/join-request-admins-ops.json
 * by serverless/join-request-admins/vectors_test.go, which fails when the code
 * stops producing them; these run them on a real SQLite with db/schema.server.sql,
 * through every row state a request can be in.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");
const VECTORS = JSON.parse(
  readFileSync(join(ROOT, "tests", "vectors", "join-request-admins-ops.json"), "utf8"),
) as Array<{ name: string; kind: "query"; sql: string }>;
const PENDING = VECTORS.find(v => v.name === "pending")!.sql;
const ADMINS = VECTORS.find(v => v.name === "admins")!.sql;

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});
afterEach(() => db.close());

function group(id: string, type = "GROUP"): void {
  db.prepare(
    `INSERT OR IGNORE INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
     VALUES (?, ?, 'x', 't', 't')`,
  ).run(id, type);
}
function member(
  conv: string,
  user: string,
  role: "OWNER" | "ADMIN" | "MEMBER",
  status: "ACCEPTED" | "PENDING" | "REJECTED" | null,
  opts: { left?: boolean; requestedBy?: string | null } = {},
): void {
  db.prepare(
    `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, left_at, requested_by)
     VALUES (?, ?, ?, ?, ?, 't', ?, ?)`,
  ).run(
    `${conv}:${user}`,
    conv,
    user,
    role,
    status,
    opts.left ? "t" : null,
    opts.requestedBy === undefined ? null : opts.requestedBy,
  );
}
const isPending = (conv: string, caller: string) =>
  db.prepare(PENDING).all(conv, caller).length > 0;
const admins = (conv: string) =>
  (db.prepare(ADMINS).all(conv) as Array<{ user_id: string }>).map(r => r.user_id);

describe("join-request.admins: who may ask", () => {
  beforeEach(() => {
    group("g-1");
    member("g-1", "owner", "OWNER", "ACCEPTED");
    member("g-1", "adm", "ADMIN", "ACCEPTED");
    member("g-1", "mem", "MEMBER", "ACCEPTED");
  });

  it("an account with a PENDING request of its own in the group may", () => {
    member("g-1", "req", "MEMBER", "PENDING", { requestedBy: "req" });
    expect(isPending("g-1", "req")).toBe(true);
  });

  it("an account that was INVITED (pending, not requested by itself) may not", () => {
    // MUTATION: requested_by = user_id dropped — an invitee lists the admins of a group that invited it.
    member("g-1", "inv", "MEMBER", "PENDING", { requestedBy: null });
    expect(isPending("g-1", "inv")).toBe(false);
    member("g-1", "inv2", "MEMBER", "PENDING", { requestedBy: "adm" });
    expect(isPending("g-1", "inv2")).toBe(false);
  });

  it("ends by itself when the request is answered or withdrawn", () => {
    member("g-1", "acc", "MEMBER", "ACCEPTED", { requestedBy: "acc" });
    member("g-1", "rej", "MEMBER", "REJECTED", { requestedBy: "rej" });
    member("g-1", "wd", "MEMBER", "PENDING", { requestedBy: "wd", left: true });
    // MUTATION: the status term dropped — an accepted or rejected request still reads.
    expect(isPending("g-1", "acc")).toBe(false);
    expect(isPending("g-1", "rej")).toBe(false);
    // MUTATION: left_at dropped — a withdrawn request still reads.
    expect(isPending("g-1", "wd")).toBe(false);
  });

  it("a member, an admin, a stranger and a requester of ANOTHER group may not", () => {
    group("g-2");
    member("g-2", "req2", "MEMBER", "PENDING", { requestedBy: "req2" });
    expect(isPending("g-1", "mem")).toBe(false);
    expect(isPending("g-1", "adm")).toBe(false);
    expect(isPending("g-1", "stranger")).toBe(false);
    // MUTATION: the conversation not bound — a pending request anywhere reads every group.
    expect(isPending("g-1", "req2")).toBe(false);
    expect(isPending("g-2", "req2")).toBe(true);
  });

  it("reads no conversation type: a DM has no server row", () => {
    // MUTATION: the DIRECT exclusion brought back — a pair's row read again.
    expect(PENDING).not.toMatch(/conversation_type|DIRECT/);
  });

  it("a group that does not exist is the same empty answer as one the caller is not in", () => {
    expect(isPending("g-nope", "req")).toBe(false);
    expect(isPending("g-1", "req")).toBe(false);
  });
});

describe("join-request.admins: who the admins are", () => {
  it("are the group's current OWNER and ADMIN accounts, ordered, and nobody else", () => {
    group("g-1");
    member("g-1", "z-owner", "OWNER", "ACCEPTED");
    member("g-1", "b-adm", "ADMIN", "ACCEPTED");
    member("g-1", "a-adm", "ADMIN", "ACCEPTED");
    member("g-1", "mem", "MEMBER", "ACCEPTED");
    member("g-1", "req", "MEMBER", "PENDING", { requestedBy: "req" });
    expect(admins("g-1")).toEqual(["a-adm", "b-adm", "z-owner"]);
  });

  it("an admin promoted after the request is there, one who left or was demoted is not", () => {
    group("g-1");
    member("g-1", "adm", "ADMIN", "ACCEPTED");
    member("g-1", "gone", "ADMIN", "ACCEPTED", { left: true });
    member("g-1", "was", "MEMBER", "ACCEPTED"); // demoted (role is the current one)
    member("g-1", "req", "MEMBER", "PENDING", { requestedBy: "req" });
    expect(admins("g-1")).toEqual(["adm"]);
    // The promotion lands after the request: the next read names it.
    db.prepare(`UPDATE conversation_participants SET role = 'ADMIN' WHERE user_id = 'was'`).run();
    expect(admins("g-1")).toEqual(["adm", "was"]);
  });

  it("a pending ADMIN row (an invited admin) is not yet an admin of the group", () => {
    group("g-1");
    member("g-1", "adm", "ADMIN", "ACCEPTED");
    member("g-1", "inv-adm", "ADMIN", "PENDING");
    // MUTATION: the accepted term dropped — the requester shows itself to an account that never joined.
    expect(admins("g-1")).toEqual(["adm"]);
  });

  it("is at most 50, by id", () => {
    group("g-1");
    for (let i = 0; i < 60; i++)
      member("g-1", `adm-${String(i).padStart(2, "0")}`, "ADMIN", "ACCEPTED");
    const got = admins("g-1");
    // MUTATION: the bound dropped — a request fans a grant out to a thousand accounts.
    expect(got).toHaveLength(50);
    expect(got[0]).toBe("adm-00");
    expect(got[49]).toBe("adm-49");
  });
});
