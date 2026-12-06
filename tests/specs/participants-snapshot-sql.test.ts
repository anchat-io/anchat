/**
 * conversation.participants-snapshot's read, EXECUTED.
 *
 * The statement serverless/conversation-participants-snapshot sends — written
 * to tests/vectors/participants-snapshot-ops.json by its vectors_test.go, which
 * fails when the code stops producing it — run against a real SQLite with
 * db/schema.server.sql.
 *
 * The rule: a pending join request is admins-only data, as a ban is. Another
 * person's request — open, withdrawn or declined — is served only to an
 * accepted, current owner or admin of the group; a member is served every other
 * row (an invitation among them) and the caller's own request is theirs. A
 * device promoted to admin reads the group's open requests here.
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
  readFileSync(join(ROOT, "tests", "vectors", "participants-snapshot-ops.json"), "utf8"),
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
  row("legacy", { status: null }); // NULL is ACCEPTED: a NULL never drops a row
  row("invitee", { status: "PENDING", invitedBy: "owner" });
  row("asker", { status: "PENDING", requestedBy: "asker" });
  row("withdrew", { status: "PENDING", requestedBy: "withdrew", leftAt: "gone" });
  row("declined", { status: "DECLINED", requestedBy: "declined", leftAt: "gone" });
  row("left", { leftAt: "gone" });
});
afterEach(() => db.close());

const EVERYONE = ["asker", "declined", "invitee", "left", "legacy", "member", "owner", "withdrew"];
const NO_REQUESTS = ["invitee", "left", "legacy", "member", "owner"];

test("the vector reads g1 for the caller me", () => {
  expect(READ.args).toEqual(["g1", "me", "me"]);
});

test("a plain member is served no other person's request — an invitation and a departure it is", () => {
  row("me", {});
  // MUTATION: the filter dropped — a member's reconcile stores other people's requests.
  expect(served()).toEqual([...NO_REQUESTS, "me"].sort());
});

test.each(["OWNER", "ADMIN"])(
  "an accepted %s is served every row, the requests among them",
  role => {
    row("me", { role });
    // MUTATION: the admin clause dropped — a promoted admin's read finds no request.
    expect(served()).toEqual([...EVERYONE, "me"].sort());
  },
);

test("an admin whose own row is still pending, or who left, is served none of them", () => {
  row("me", { role: "ADMIN", status: "PENDING", invitedBy: "owner" });
  expect(served()).toEqual([...NO_REQUESTS, "me"].sort());
  db.exec(`UPDATE conversation_participants SET acceptance_status = 'ACCEPTED', left_at = 'gone'
            WHERE conversation_id = 'g1' AND user_id = 'me'`);
  expect(served()).toEqual([...NO_REQUESTS, "me"].sort());
});

test("the caller's own request is theirs", () => {
  row("me", { status: "PENDING", requestedBy: "me" });
  expect(served()).toContain("me");
  expect(served()).not.toContain("asker");
});
