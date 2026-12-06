/**
 * group.takedown's commit, EXECUTED.
 *
 * The exact statements serverless/group-takedown-admin commits — written to
 * tests/vectors/group-takedown-ops.json by its vectors_test.go, which fails
 * when the code stops producing them — run against a real SQLite with
 * db/schema.server.sql. The rule: the operator's takedown of a PUBLIC group is
 * the owner's delete (every member left, the rooms with it), plus a notice from
 * AnChat to every ACCEPTED member and the owner (never a pending invitee or a
 * join request), the group's slug held and the takedown recorded — each read
 * from the group BEFORE the delete clears it — and nothing at all for a group
 * that is not public and live as the commit starts.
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
const [TAKEDOWN] = (
  JSON.parse(readFileSync(join(ROOT, "tests", "vectors", "group-takedown-ops.json"), "utf8")) as {
    name: string;
    ops: Op[];
  }[]
).map(v => v.ops);

type Rows = Record<string, unknown>[];
let db: DatabaseSync;

function commit(ops: Op[]): void {
  db.exec("BEGIN");
  try {
    for (const op of ops) {
      const st = db.prepare(op.sql);
      if (op.kind === "query") st.all(...((op.args ?? []) as never[]));
      else st.run(...((op.args ?? []) as never[]));
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
const all = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...(args as never[])) as Rows;
const one = (sql: string, ...args: unknown[]) => all(sql, ...args)[0];

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO conversations (conversation_id, conversation_type, name, created_by, created_at, updated_at, slug, status, is_public)
           VALUES ('conv-1', 'GROUP', 'Spam Hub', 'user-1', 't', 't', 'spam-hub', 'ACTIVE', 1),
                  ('room-1', 'CHANNEL', 'r', 'user-1', 't', 't', NULL, 'ACTIVE', 0),
                  ('other', 'GROUP', 'Other', 'user-9', 't', 't', 'other-group', 'ACTIVE', 1);
           INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
           VALUES ('r1', 'room-1', 'conv-1', 'one', 'user-1', 't');
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, acceptance_status, requested_by, joined_at)
           VALUES ('c:1', 'conv-1', 'user-1', 'OWNER', 'ACCEPTED', NULL, 't'),
                  ('c:2', 'conv-1', 'user-2', 'MEMBER', 'ACCEPTED', NULL, 't'),
                  ('c:3', 'conv-1', 'user-3', 'MEMBER', NULL, NULL, 't'),
                  ('c:4', 'conv-1', 'user-4', 'MEMBER', 'PENDING', NULL, 't'),
                  ('c:5', 'conv-1', 'user-5', 'MEMBER', 'PENDING', 'user-5', 't'),
                  ('r1:2', 'room-1', 'user-2', 'MEMBER', 'ACCEPTED', NULL, 't'),
                  ('o:2', 'other', 'user-2', 'MEMBER', 'ACCEPTED', NULL, 't');`);
});
afterEach(() => db.close());

const current = (conv: string) =>
  all(
    `SELECT user_id FROM conversation_participants WHERE conversation_id = ? AND left_at IS NULL ORDER BY 1`,
    conv,
  ).map(r => r.user_id);

describe("a public group's takedown", () => {
  test("is the owner's delete: the group and its rooms end for everyone in them", () => {
    commit(TAKEDOWN);
    for (const c of ["conv-1", "room-1"]) {
      expect(one(`SELECT status, slug FROM conversations WHERE conversation_id = ?`, c)).toEqual({
        status: "DELETED",
        slug: null,
      });
      expect(current(c)).toEqual([]);
    }
    // Another group of the same member is not touched.
    expect(current("other")).toEqual(["user-2"]);
    expect(one(`SELECT status FROM conversations WHERE conversation_id = 'other'`)).toEqual({
      status: "ACTIVE",
    });
  });

  test("tells the accepted members and the owner, never an invitee or a requester", () => {
    commit(TAKEDOWN);
    // MUTATION: the recipients read after the delete — nobody is left to tell.
    expect(
      all(`SELECT user_id FROM system_notice_recipients ORDER BY 1`).map(r => r.user_id),
    ).toEqual(["user-1", "user-2", "user-3"]);
    const notice = one(`SELECT title, body, action, recipient_count FROM system_notices`);
    expect(notice).toEqual({
      title: "A group was removed",
      body: "AnChat removed the public group “Spam Hub” because it broke the Terms of Use.",
      action: null,
      recipient_count: 3,
    });
    // Each copy on the recipient's own account topic, in the commit.
    expect(
      all(`SELECT topic FROM events WHERE type = 'system_notice.published' ORDER BY topic`).map(
        r => r.topic,
      ),
    ).toEqual(["user/user-1/account", "user/user-2/account", "user/user-3/account"]);
    // The owner's delete reaches every participant's feed, as it always did.
    const deleted = all(`SELECT topic, data FROM events WHERE type = 'conversation.deleted'`);
    expect(deleted.map(r => r.topic)).toContain("user/user-2/feed");
    expect(JSON.parse(String(deleted[0].data))).toMatchObject({
      user_id: "user-1",
      removed_by: "anchat",
    });
  });

  test("holds the slug and records the takedown, read before the delete cleared it", () => {
    commit(TAKEDOWN);
    // MUTATION: the hold placed after ConversationDeleteOps — the slug is NULL by then.
    expect(one(`SELECT name, reason FROM held_names`)).toEqual({
      name: "spam-hub",
      reason: "takedown",
    });
    expect(one(`SELECT conversation_id, slug, reason, member_count FROM group_takedowns`)).toEqual({
      conversation_id: "conv-1",
      slug: "spam-hub",
      reason: "spam",
      member_count: 3,
    });
  });

  test("a slug held already stays as it was", () => {
    db.exec(
      `INSERT INTO held_names (name, reason, note, created_at) VALUES ('spam-hub', 'operator', 'kept', 1)`,
    );
    commit(TAKEDOWN);
    expect(one(`SELECT reason, note FROM held_names`)).toEqual({
      reason: "operator",
      note: "kept",
    });
  });

  for (const [why, setup] of [
    ["made private", `UPDATE conversations SET is_public = 0 WHERE conversation_id = 'conv-1'`],
    ["deleted", `UPDATE conversations SET deleted_at = 't2' WHERE conversation_id = 'conv-1'`],
  ] as const) {
    test(`a group ${why} since it was read: nothing is written but the refusal`, () => {
      db.exec(setup);
      commit(TAKEDOWN);
      // MUTATION: the guard dropped — a private group taken down.
      expect(current("conv-1")).toEqual(["user-1", "user-2", "user-3", "user-4", "user-5"]);
      expect(all(`SELECT * FROM system_notices`)).toEqual([]);
      expect(all(`SELECT * FROM held_names`)).toEqual([]);
      expect(all(`SELECT * FROM group_takedowns`)).toEqual([]);
      expect(all(`SELECT * FROM events`)).toEqual([]);
      expect(one(`SELECT applied FROM idempotency_log`)).toEqual({ applied: 0 });
    });
  }
});
