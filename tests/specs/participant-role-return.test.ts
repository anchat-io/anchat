/**
 * A member who leaves, or is removed, and is invited again comes back a MEMBER — and the group's owner, read from `conversations.created_by`,
 * is the one role that survives.
 *
 * The exact statements participant-remove, participant-add and
 * conversation-transfer-owner commit (their vectors, written by their
 * vectors_test.go) run IN SEQUENCE against one real SQLite with
 * db/schema.server.sql, so a departure and the return after it are tested as
 * one history, not as two halves.
 *
 * RULE FOR THIS FILE: one history per test; every assertion traces to
 * "a return starts as a MEMBER, whatever the old row held; only created_by is
 * the owner".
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
const load = (file: string) =>
  Object.fromEntries(
    (
      JSON.parse(readFileSync(join(ROOT, "tests", "vectors", file), "utf8")) as {
        name: string;
        ops: Op[];
      }[]
    ).map(v => [v.name, v.ops]),
  );
const REMOVE = load("participant-remove-ops.json");
const ADD = load("participant-add-ops.json");
const TRANSFER = load("conversation-transfer-owner-ops.json");
const ASK = load("join-request-create-ops.json");
const APPROVE = load("join-request-approve-ops.json");
const [IS_ADMIN] = JSON.parse(
  readFileSync(join(ROOT, "tests", "vectors", "is-admin-ops.json"), "utf8"),
) as { sql: string }[];

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  // conv-1 is user-1's; user-2 is its ADMIN and user-3 a MEMBER.
  db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
           VALUES ('conv-1', 'GROUP', 'user-1', 't', 't'), ('room-1', 'CHANNEL', 'user-1', 't', 't');
           INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
           VALUES ('r1', 'room-1', 'conv-1', 'one', 'user-1', 't');
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
           VALUES ('conv-1:user-1', 'conv-1', 'user-1', 'OWNER', 't', 'ACCEPTED'),
                  ('conv-1:user-2', 'conv-1', 'user-2', 'ADMIN', 't', 'ACCEPTED'),
                  ('conv-1:user-3', 'conv-1', 'user-3', 'MEMBER', 't', 'ACCEPTED'),
                  ('room-1:user-1', 'room-1', 'user-1', 'MEMBER', 't', 'ACCEPTED'),
                  ('room-1:user-2', 'room-1', 'user-2', 'MEMBER', 't', 'ACCEPTED');`);
});
afterEach(() => db.close());

/** One commit, as the host runs it: every statement in one transaction. */
function committed(ops: Op[]): void {
  db.exec("BEGIN");
  for (const op of ops) {
    try {
      const st = db.prepare(op.sql);
      const args = (op.args ?? []) as never[];
      if (op.kind === "query") st.all(...args);
      else st.run(...args);
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  db.exec("COMMIT");
}

const member = (user: string) =>
  db
    .prepare(
      `SELECT role, acceptance_status, left_at IS NOT NULL AS left
       FROM conversation_participants WHERE conversation_id = 'conv-1' AND user_id = ?`,
    )
    .get(user) as { role: string; acceptance_status: string; left: number };
const owners = () =>
  db
    .prepare(
      `SELECT user_id FROM conversation_participants
       WHERE conversation_id = 'conv-1' AND role = 'OWNER' ORDER BY user_id`,
    )
    .all()
    .map(r => r.user_id);
const createdBy = () =>
  (
    db.prepare(`SELECT created_by FROM conversations WHERE conversation_id = 'conv-1'`).get() as {
      created_by: string;
    }
  ).created_by;

describe("a return starts as a MEMBER", () => {
  test("an ADMIN who leaves and is invited again is a PENDING MEMBER", () => {
    committed(REMOVE["user-2 leaves conv-1"]);
    expect(member("user-2")).toMatchObject({ role: "MEMBER", left: 1 });

    committed(ADD["user-1 re-invites user-2"]);

    expect(member("user-2")).toEqual({ role: "MEMBER", acceptance_status: "PENDING", left: 0 });
  });

  test("an ADMIN who is removed and is invited again is a PENDING MEMBER", () => {
    committed(REMOVE["user-1 removes user-2"]);
    expect(member("user-2")).toMatchObject({ role: "MEMBER", left: 1 });

    committed(ADD["user-1 re-invites user-2"]);

    expect(member("user-2")).toEqual({ role: "MEMBER", acceptance_status: "PENDING", left: 0 });
  });

  test("a member nobody removed keeps the role through someone else's departure", () => {
    committed(REMOVE["user-1 removes user-2"]);

    expect(member("user-1")).toEqual({ role: "OWNER", acceptance_status: "ACCEPTED", left: 0 });
    expect(member("user-3")).toEqual({ role: "MEMBER", acceptance_status: "ACCEPTED", left: 0 });
  });
});

describe("the owner is whoever created_by names", () => {
  test("an owner an admin removed, and invited again while the group is still theirs, is the OWNER", () => {
    committed(REMOVE["user-2 removes user-1"]);
    expect(member("user-1")).toMatchObject({ role: "OWNER", left: 1 });

    committed(ADD["user-2 re-invites user-1"]);

    expect(createdBy()).toBe("user-1");
    expect(member("user-1")).toEqual({ role: "OWNER", acceptance_status: "PENDING", left: 0 });
    expect(owners()).toEqual(["user-1"]);
  });

  test("an owner removed, who hands the group over, and is invited again is a MEMBER: one OWNER", () => {
    committed(REMOVE["user-2 removes user-1"]);
    committed(TRANSFER["user-1 hands conv-1 to user-2"]);
    // The hand-over demotes only a row that has not left: the evicted owner's
    // row keeps the role it had — nothing reads it while it has left, and a
    // return does not take it from the row.
    expect(createdBy()).toBe("user-2");
    expect(owners()).toEqual(["user-1", "user-2"]);

    committed(ADD["user-2 re-invites user-1"]);

    expect(member("user-1")).toEqual({ role: "MEMBER", acceptance_status: "PENDING", left: 0 });
    expect(owners()).toEqual(["user-2"]);
  });
});

describe("a role is a right only once the membership is accepted", () => {
  const isAdmin = (user: string) =>
    db.prepare(IS_ADMIN.sql).all(user, "conv-1", "conv-1").length > 0;

  test("an owner an admin removed, who asks to come back, is no admin until approved, then the OWNER", () => {
    committed(REMOVE["user-2 removes user-1"]);
    expect(isAdmin("user-1")).toBe(false);

    // A request is taken by a live, public group alone.
    db.exec(
      `UPDATE conversations SET status = 'ACTIVE', is_public = 1 WHERE conversation_id = 'conv-1'`,
    );
    committed(ASK["user-1 asks conv-1"]);
    // The row carries the owner role (created_by is still theirs) and holds no
    // right to use it: it cannot approve its own request.
    expect(member("user-1")).toEqual({ role: "OWNER", acceptance_status: "PENDING", left: 0 });
    expect(isAdmin("user-1")).toBe(false);

    committed(APPROVE["user-2 approves user-1 in conv-1"]);

    expect(member("user-1")).toEqual({ role: "OWNER", acceptance_status: "ACCEPTED", left: 0 });
    expect(isAdmin("user-1")).toBe(true);
    expect(owners()).toEqual(["user-1"]);
  });

  test("an owner removed and invited again is no admin until they accept", () => {
    committed(REMOVE["user-2 removes user-1"]);

    committed(ADD["user-2 re-invites user-1"]);

    expect(member("user-1")).toEqual({ role: "OWNER", acceptance_status: "PENDING", left: 0 });
    expect(isAdmin("user-1")).toBe(false);
  });

  test("an invitee promoted before they accept is no admin until they do", () => {
    db.exec(
      `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
       VALUES ('conv-1:invitee', 'conv-1', 'invitee', 'ADMIN', 't', 'PENDING')`,
    );

    expect(isAdmin("invitee")).toBe(false);
  });
});
