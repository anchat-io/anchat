/**
 * message.create's statements, EXECUTED.
 *
 * serverless/message-create/vectors_test.go writes the exact commit a send makes
 * to tests/vectors/message-create-ops.json, and fails when the code stops
 * producing it; these run that commit against a real SQLite with
 * db/schema.server.sql, failing as the host fails it: whole, at the statement
 * that failed.
 *
 * What each case holds is the rule: the message, its event and its record
 * land at one seq; the copies go to the members the commit selects and carry
 * the message's seqs; the push trigger is a wake as its handler parses it; the
 * answer says where the message stands; a send sent twice commits once; an id
 * another message holds fails the send at the message, never at its record;
 * and only an accepted, current member writes. No DM rule rides it
 * A DM has no server row (its messages are deposits), so
 * neither a request's status nor a person's block is judged here.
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
    JSON.parse(readFileSync(join(ROOT, "tests", "vectors", "message-create-ops.json"), "utf8")) as {
      name: string;
      ops: Op[];
    }[]
  ).map(v => [v.name, v.ops]),
);

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, status)
           VALUES ('c-1', 'GROUP', 'user-1', 't', 't', 'ACTIVE'), ('c-other', 'GROUP', 'user-9', 't', 't', 'ACTIVE');
           -- An archive: the notice carries the model as the row holds it, not the default.
           UPDATE conversations SET crypto_model = 'archive' WHERE conversation_id = 'c-1';
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
           VALUES ('c-1:user-1', 'c-1', 'user-1', 'OWNER', 't', 'ACCEPTED'),
                  ('c-1:user-2', 'c-1', 'user-2', 'MEMBER', 't', NULL),
                  -- An invitee who has not accepted: not a member yet.
                  ('c-1:pending', 'c-1', 'pending', 'MEMBER', 't', 'PENDING');
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status)
           VALUES ('c-1:gone', 'c-1', 'gone', 'MEMBER', 't', 't', 'ACCEPTED');`);
});
afterEach(() => db.close());

type Rows = Record<string, unknown>[];

/** One commit, as the host runs it: every statement in one transaction, rolled
 *  back whole when one fails — and then the index of the one that failed, and
 *  whether it broke a constraint (Orama's CONSTRAINT_VIOLATION). */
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
const indexOf = (ops: Op[], fragment: string) => ops.findIndex(o => o.sql.includes(fragment));
const json = (v: unknown) => JSON.parse(String(v)) as Record<string, unknown>;

describe("a send commits once", () => {
  test("the message, its event and its record at one seq, and the answer says where it stands", () => {
    const { reads } = committed(VECTORS["send m-1"]);

    expect(
      one(
        `SELECT server_seq, created_seq, sealed_by_device_id FROM messages WHERE message_id = 'm-1'`,
      ),
    ).toEqual({
      server_seq: 1,
      created_seq: 1,
      sealed_by_device_id: "ios-b",
    });
    expect(one(`SELECT last_seq FROM conversations WHERE conversation_id = 'c-1'`)?.last_seq).toBe(
      1,
    );
    const ev = all(`SELECT seq, type, data FROM events WHERE topic = 'conversation/c-1'`);
    expect(ev.map(e => [e.seq, e.type])).toEqual([[1, "message.new"]]);
    expect(json(ev[0].data)).toMatchObject({
      message_id: "m-1",
      encrypted_content: "AAAA",
      server_seq: 1,
      created_seq: 1,
    });

    const answer = json(reads[reads.length - 1][0]?.answer);
    expect(answer).toEqual({
      result: {
        message_id: "m-1",
        server_seq: 1,
        created_seq: 1,
        server_timestamp: 1790000000000,
        recipients: 2,
      },
    });
    expect(all(`SELECT * FROM commit_marks`)).toEqual([]);
  });

  test("owes the message to every accepted member's feed — never a pending invitee, never one who left", () => {
    committed(VECTORS["send m-1"]);

    // The copies are appended in the commit, each at its feed's next seq; the
    // row each leaves owed is the wake sent after it.
    const copies = all(
      `SELECT topic, seq, type, data FROM events WHERE topic LIKE 'user/%' ORDER BY topic`,
    );
    expect(copies.map(c => [c.topic, c.seq])).toEqual([
      ["user/user-1/feed", 1],
      ["user/user-2/feed", 1],
    ]);
    // A NOTICE, NOT THE MESSAGE: the ids, the version, where it
    // stands and the crypto model, built from the row — never its body, which
    // stays on the conversation's own event and in the row.
    // MUTATION: the full message back on the feeds.
    for (const c of copies) {
      expect(c.type).toBe("message.notice");
      const data = json(c.data);
      expect(data).toEqual({
        message_id: "m-1",
        conversation_id: "c-1",
        sender_id: "user-1",
        version_id: data.version_id,
        sent_at: data.sent_at,
        crypto_model: "archive",
        server_seq: 1,
        created_seq: 1,
        server_timestamp: data.server_timestamp,
      });
      expect(data.version_id).toBe(
        one(`SELECT version_id FROM messages WHERE message_id = 'm-1'`)?.version_id,
      );
      expect(data.sent_at).toBe(
        one(`SELECT sent_at FROM messages WHERE message_id = 'm-1'`)?.sent_at,
      );
      expect(typeof data.server_timestamp).toBe("number");
    }
    // The conversation's own event keeps the body.
    expect(
      json(one(`SELECT data FROM events WHERE topic = 'conversation/c-1'`)?.data),
    ).toMatchObject({ encrypted_content: "AAAA" });
    expect(
      all(`SELECT part, topic, kind, event_type, data FROM fanout_owed WHERE part = '#home'`),
    ).toEqual([
      {
        part: "#home",
        topic: "conversation/c-1",
        kind: "wake",
        event_type: "message.new",
        data: "",
      },
    ]);
    const wakes = all(
      `SELECT topic, event_type, data FROM fanout_owed WHERE kind = 'wake' AND part != '#home' ORDER BY topic`,
    );
    expect(wakes).toEqual([
      { topic: "user/user-1/feed", event_type: "message.notice", data: "" },
      { topic: "user/user-2/feed", event_type: "message.notice", data: "" },
    ]);
    expect(all(`SELECT * FROM fanout_owed WHERE kind = 'event'`)).toEqual([]);
  });

  test("owes the push trigger once, as the wake message-push-handler parses, and appends nothing to its topic", () => {
    committed(VECTORS["send m-1"]);

    const push = all(`SELECT topic, kind, data FROM fanout_owed WHERE kind = 'publish'`);
    expect(push).toHaveLength(1);
    expect(push[0].topic).toBe("messages:new");
    const wake = json(push[0].data);
    expect(wake).toMatchObject({
      kind: "event",
      topic: "messages:new",
      data: {
        topic: "messages:new",
        seq: 1,
        type: "message.new",
        ids: { message_id: "m-1", conversation_id: "c-1", sender_id: "user-1" },
      },
    });
    expect(typeof (wake.data as Record<string, unknown>).server_timestamp).toBe("number");
    expect(all(`SELECT * FROM events WHERE topic = 'messages:new'`)).toEqual([]);
  });

  test("a second message stands at the next seq, and is answered there", () => {
    committed(VECTORS["send m-1"]);
    const { reads } = committed(VECTORS["send m-2"]);

    expect(json(reads[reads.length - 1][0]?.answer)).toMatchObject({
      result: { server_seq: 2, created_seq: 2 },
    });
    expect(one(`SELECT created_seq FROM messages WHERE message_id = 'm-1'`)?.created_seq).toBe(1);
  });

  test("sent again over the first, it fails whole at its record: one message, one event, its copies once", () => {
    committed(VECTORS["send m-1"]);

    const again = run(VECTORS["send m-1"]);

    expect(again).toEqual({
      failedAt: indexOf(VECTORS["send m-1"], "INSERT INTO idempotency_log"),
      constraint: true,
    });
    expect(all(`SELECT * FROM messages`)).toHaveLength(1);
    // The home event and the two feeds' copies, once — owed with the push
    // trigger and the conversation's own wake, once.
    expect(all(`SELECT * FROM events`)).toHaveLength(3);
    expect(all(`SELECT * FROM fanout_owed`)).toHaveLength(4);
  });
});

describe("an id another message holds", () => {
  test("fails the send at the message's insert, after its record — nothing of it is written", () => {
    db.exec(`INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at, server_seq, created_seq)
             VALUES ('m-1', 'c-other', 'user-9', 'THEIRS', 't', 3, 3)`);
    const ops = VECTORS["send m-1"];

    const r = run(ops);

    expect(r).toEqual({ failedAt: indexOf(ops, "INSERT INTO messages"), constraint: true });
    expect(indexOf(ops, "INSERT INTO messages")).toBeGreaterThan(
      indexOf(ops, "INSERT INTO idempotency_log"),
    );
    expect(
      one(`SELECT conversation_id, encrypted_content FROM messages WHERE message_id = 'm-1'`),
    ).toEqual({
      conversation_id: "c-other",
      encrypted_content: "THEIRS",
    });
    expect(all(`SELECT * FROM idempotency_log`)).toEqual([]);
    expect(all(`SELECT * FROM events`)).toEqual([]);
    expect(all(`SELECT * FROM fanout_owed`)).toEqual([]);
  });
});

describe("the attachment ids a message names", () => {
  test("are claimed for it in its commit", () => {
    committed(VECTORS["send m-1 with attachments"]);

    expect(
      all(`SELECT attachment_id, message_id FROM attachment_claims ORDER BY attachment_id`),
    ).toEqual([
      { attachment_id: "att-1", message_id: "m-1" },
      { attachment_id: "att-2", message_id: "m-1" },
    ]);
  });

  test("one another message took meanwhile fails the send at that claim, a statement of the change", () => {
    db.exec(
      `INSERT INTO attachment_claims (attachment_id, message_id, conversation_id) VALUES ('att-2', 'm-alice', 'c-1')`,
    );
    const ops = VECTORS["send m-1 with attachments"];

    const r = run(ops);

    const claims = ops.flatMap((o, i) =>
      o.sql.includes("INSERT INTO attachment_claims") ? [i] : [],
    );
    expect(r).toEqual({ failedAt: claims[1], constraint: true });
    expect(all(`SELECT * FROM messages`)).toEqual([]);
    expect(all(`SELECT message_id FROM attachment_claims`)).toEqual([{ message_id: "m-alice" }]);
  });

  test("their files and thumbnails are claimed for it too, and a file another message named fails the send", () => {
    committed(VECTORS["send m-1 with attachments"]);
    expect(
      all(`SELECT file_id, attachment_id, role FROM attachment_files ORDER BY attachment_id, role`),
    ).toEqual([
      {
        file_id: "0123456789abcdef0123456789abcdef",
        attachment_id: "att-1",
        role: "file",
      },
      {
        file_id: "fedcba9876543210fedcba9876543210",
        attachment_id: "att-1",
        role: "thumbnail",
      },
      {
        file_id: "11112222333344445555666677778888",
        attachment_id: "att-2",
        role: "file",
      },
    ]);

    // A recipient's message naming the sender's thumbnail as its own file.
    db.exec(`DELETE FROM attachment_claims; DELETE FROM messages; DELETE FROM idempotency_log;
             DELETE FROM attachment_files WHERE role = 'file'`);
    const ops = VECTORS["send m-1 with attachments"];
    const r = run(ops);

    // MUTATION: files left unclaimed — a recipient names the sender's file as
    // their attachment's, and releases it with "free up space".
    const files = ops.flatMap((o, i) =>
      o.sql.includes("INSERT INTO attachment_files") ? [i] : [],
    );
    expect(r).toEqual({ failedAt: files[1], constraint: true });
    expect(all(`SELECT * FROM messages`)).toEqual([]);
  });
});

describe("no DM rule rides the send", () => {
  test("a conversation's status holds no member's message back", () => {
    db.exec(`UPDATE conversations SET status = 'PENDING_ACCEPTANCE' WHERE conversation_id = 'c-1'`);

    committed(VECTORS["send m-1"]);

    // MUTATION: the DM request guard brought back on the status
    // alone — a group's members are refused their own messages.
    expect(all(`SELECT message_id FROM messages`)).toEqual([{ message_id: "m-1" }]);
    expect(all(`SELECT applied, server_seq FROM idempotency_log`)).toEqual([
      { applied: 1, server_seq: 1 },
    ]);
  });

  test("no statement of the send names a DM or a person's block", () => {
    // MUTATION: a DIRECT branch or a block read back in the commit.
    for (const op of VECTORS["send m-1"]) {
      expect({ sql: op.sql, dm: /DIRECT|user_blocks/.test(op.sql) }).toEqual({
        sql: op.sql,
        dm: false,
      });
    }
  });
});

describe("only an accepted, current member writes into a conversation", () => {
  // The vector's sender is user-1; each case makes user-1 something other than
  // an accepted member of c-1.
  const refusal = (reads: Rows[]) => json(reads[reads.length - 1][0]?.answer);
  const refusedFor = (reason: string) => ({
    result: null,
    error: { code: "AUTH_FORBIDDEN", message: reason, retryable: false, details: { reason } },
  });
  const nothingWritten = () => {
    for (const table of ["messages", "message_receipts", "events", "fanout_owed"]) {
      expect(all(`SELECT * FROM ${table}`)).toEqual([]);
    }
    expect(all(`SELECT applied FROM idempotency_log`)).toEqual([{ applied: 0 }]);
  };

  test.each([
    [
      "a join request still open",
      `UPDATE conversation_participants SET acceptance_status = 'PENDING', requested_by = 'user-1' WHERE participant_id = 'c-1:user-1'`,
    ],
    [
      "an invitation not accepted",
      `UPDATE conversation_participants SET acceptance_status = 'PENDING' WHERE participant_id = 'c-1:user-1'`,
    ],
    [
      "a member removed since the read",
      `UPDATE conversation_participants SET left_at = 't2' WHERE participant_id = 'c-1:user-1'`,
    ],
  ])("%s: refused in the commit, by name, with nothing written", (_, state) => {
    db.exec(state);

    const { reads } = committed(VECTORS["send m-1"]);

    // MUTATION: the guard dropped — the stranger's message is stored, owed to
    // every member's feed and pushed.
    expect(refusal(reads)).toEqual(refusedFor("not_a_participant"));
    nothingWritten();
  });
});

describe("a read-only room is posted in by its group's owner and admins", () => {
  // c-1 becomes a room of the public group g-1, closed to members. The
  // sender's role is the GROUP's: their row in the room says OWNER (a legacy
  // room row), which grants nothing.
  const closeRoom = (groupRole: string, acceptance = "ACCEPTED", flag = 1) =>
    db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, status)
             VALUES ('g-1', 'GROUP', 'user-9', 't', 't', 'ACTIVE');
             INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
             VALUES ('g-1:user-1', 'g-1', 'user-1', '${groupRole}', 't', '${acceptance}');
             UPDATE conversations SET conversation_type = 'CHANNEL' WHERE conversation_id = 'c-1';
             INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at, posting_admins_only)
             VALUES ('room-1', 'c-1', 'g-1', 'Announcements', 'user-9', 't', ${flag});`);
  const answer = (reads: Rows[]) => json(reads[reads.length - 1][0]?.answer);
  const readOnly = {
    result: null,
    error: {
      code: "ROOM_READ_ONLY",
      message: "posting_admins_only",
      retryable: false,
      details: { reason: "posting_admins_only" },
    },
  };
  const nothingWritten = () => {
    for (const table of ["messages", "message_receipts", "events", "fanout_owed"]) {
      expect(all(`SELECT * FROM ${table}`)).toEqual([]);
    }
    expect(all(`SELECT applied FROM idempotency_log`)).toEqual([{ applied: 0 }]);
  };

  test("a member's send stores nothing and is refused ROOM_READ_ONLY, never as a non-member", () => {
    closeRoom("MEMBER");

    const { reads } = committed(VECTORS["send m-1"]);

    // MUTATION: the commit's guard without MayPostStands — a room switched to
    // read-only, or a sender demoted, after the read before the commit lets the
    // member's message through to every member.
    // MUTATION: the room's own participant row read for the role — its OWNER
    // row lets the member post.
    expect(answer(reads)).toEqual(readOnly);
    nothingWritten();
  });

  test("a demotion landed between the read and the commit is refused by the commit", () => {
    closeRoom("ADMIN");
    db.exec(
      `UPDATE conversation_participants SET role = 'MEMBER' WHERE participant_id = 'g-1:user-1'`,
    );

    const { reads } = committed(VECTORS["send m-1"]);

    expect(answer(reads)).toEqual(readOnly);
    nothingWritten();
  });

  test.each([["OWNER"], ["ADMIN"]])("the group's %s posts", role => {
    closeRoom(role);

    const { reads } = committed(VECTORS["send m-1"]);

    expect(answer(reads)).toMatchObject({ result: { message_id: "m-1", server_seq: 1 } });
    expect(all(`SELECT message_id FROM messages`)).toEqual([{ message_id: "m-1" }]);
  });

  test("an admin's row still pending grants nothing", () => {
    closeRoom("ADMIN", "PENDING");

    const { reads } = committed(VECTORS["send m-1"]);

    expect(answer(reads)).toEqual(readOnly);
    nothingWritten();
  });

  test("a room open to members, and a conversation that is no room, take a member's send", () => {
    closeRoom("MEMBER", "ACCEPTED", 0);

    const { reads } = committed(VECTORS["send m-1"]);

    expect(answer(reads)).toMatchObject({ result: { message_id: "m-1" } });
    // General is the group itself: no room row, nothing to close. The other
    // cases of this file send into it as a member's conversation.
  });

  test("a sender who is no participant of the closed room is told that, by its own name", () => {
    closeRoom("MEMBER");
    db.exec(
      `UPDATE conversation_participants SET left_at = 't2' WHERE participant_id = 'c-1:user-1'`,
    );

    const { reads } = committed(VECTORS["send m-1"]);

    // MUTATION: the posting refusal outside the membership's — a removed
    // member is told "read only" and keeps the room on their phone.
    expect(answer(reads)).toEqual({
      result: null,
      error: {
        code: "AUTH_FORBIDDEN",
        message: "not_a_participant",
        retryable: false,
        details: { reason: "not_a_participant" },
      },
    });
    nothingWritten();
  });
});
