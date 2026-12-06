/**
 * group-state.fetch's membership read, EXECUTED.
 *
 * The statement serverless/group-state-fetch sends beside the chain — written to
 * tests/vectors/group-state-fetch-ops.json by its vectors_test.go, which fails
 * when the code stops producing it — run against a real SQLite with
 * db/schema.server.sql.
 *
 * The rule: a pending join request is admins-only data. A member is
 * served every current row but another person's open request (an invitation
 * among them); an accepted, current owner or admin is served the requests too;
 * the caller's own request is theirs. Declined and departed rows are never
 * served: the read is the membership the chain is measured against.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");

interface Vector {
  name: string;
  sql: string;
  args: unknown[];
}
const [READ] = JSON.parse(
  readFileSync(join(ROOT, "tests", "vectors", "group-state-fetch-ops.json"), "utf8"),
) as Vector[];

type Rows = Record<string, unknown>[];
let db: DatabaseSync;

/** The vector reads group g1 for the caller "me". */
const served = () =>
  (db.prepare(READ.sql).all(...(READ.args as never[])) as Rows).map(r => r.user_id).sort();
const row = (
  user: string,
  values: {
    role?: string;
    status?: string | null;
    requestedBy?: string;
    invitedBy?: string;
    leftAt?: string;
  },
) =>
  db
    .prepare(
      `INSERT INTO conversation_participants
         (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status, invited_by, requested_by)
       VALUES (?, 'g1', ?, ?, 't', ?, ?, ?, ?)`,
    )
    .run(
      `g1:${user}`,
      user,
      values.role ?? "MEMBER",
      values.leftAt ?? null,
      values.status === undefined ? "ACCEPTED" : values.status,
      values.invitedBy ?? null,
      values.requestedBy ?? null,
    );

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
           VALUES ('g1', 'GROUP', 'owner', 't', 't')`);
  row("owner", { role: "OWNER" });
  row("member", {});
  row("legacy", { status: null });
  row("invitee", { status: "PENDING", invitedBy: "owner" });
  row("asker", { status: "PENDING", requestedBy: "asker" });
  row("declined", { status: "DECLINED", requestedBy: "declined", leftAt: "gone" });
  row("left", { leftAt: "gone" });
});
afterEach(() => db.close());

const MEMBERS = ["invitee", "legacy", "member", "owner"];

test("the vector reads g1 for the caller me", () => {
  expect(READ.args).toEqual(["g1", "me", "me"]);
});

test("a plain member is not served another person's open request", () => {
  row("me", {});
  // MUTATION: the filter dropped — any member reads who asked to join.
  expect(served()).toEqual([...MEMBERS, "me"].sort());
});

test.each(["OWNER", "ADMIN"])("an accepted %s is served the open request too", role => {
  row("me", { role });
  // MUTATION: the admin clause dropped — the admins deciding on it lose it.
  expect(served()).toEqual([...MEMBERS, "asker", "me"].sort());
});

test("an admin row still pending is no admin", () => {
  row("me", { role: "ADMIN", status: "PENDING", invitedBy: "owner" });
  expect(served()).toEqual([...MEMBERS, "me"].sort());
});

test("the caller's own request is theirs", () => {
  row("me", { status: "PENDING", requestedBy: "me" });
  expect(served()).toEqual([...MEMBERS, "me"].sort());
});
