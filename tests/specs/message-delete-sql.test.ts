/**
 * message.delete's statements, EXECUTED.
 *
 * serverless/message-delete/vectors_test.go writes the exact commit a delete
 * makes to tests/vectors/message-delete-ops.json, and fails when the code stops
 * producing it; these run that commit against a real SQLite with
 * db/schema.server.sql, failing as the host fails it: whole, at the statement
 * that failed.
 *
 * What each case holds is the rule: a message is deleted once, at one time on
 * the row, its event and every copy; a delete that finds it deleted writes
 * nothing and is answered done; a delete sent twice commits once.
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
    JSON.parse(readFileSync(join(ROOT, "tests", "vectors", "message-delete-ops.json"), "utf8")) as {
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
           VALUES ('c-1', 'GROUP', 'user-1', 't', 't', 'ACTIVE');
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
           VALUES ('c-1:user-1', 'c-1', 'user-1', 'OWNER', 't', 'ACCEPTED'),
                  ('c-1:alice', 'c-1', 'alice', 'MEMBER', 't', 'ACCEPTED');
           INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, metadata, sent_at,
                                 server_seq, created_seq, version_id, owed_written, reply_to_message_id)
           VALUES ('m-1', 'c-1', 'user-1', 'OLD', '{"reply":"m-0"}', '2026-09-24T11:00:00.000Z',
                   5, 5, 'v0', 1, 'm-0');
           INSERT INTO event_seq (topic, next_seq) VALUES ('conversation/c-1', 5);
           INSERT INTO message_pins (pin_id, conversation_id, message_id, pinned_by, pinned_at)
           VALUES ('pin-1', 'c-1', 'm-1', 'user-1', 't');`);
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

describe("a delete of a message not deleted yet", () => {
  test("blanks the row and unpins it at the conversation's next seq, one time everywhere", () => {
    const { reads } = committed(VECTORS["delete m-1"]);

    expect(
      one(
        `SELECT deleted_at, encrypted_content, server_seq FROM messages WHERE message_id = 'm-1'`,
      ),
    ).toEqual({
      deleted_at: "2026-10-20T12:00:00.000Z",
      encrypted_content: "",
      server_seq: 6,
    });
    expect(all(`SELECT * FROM message_pins`)).toEqual([]);
    const ev = all(`SELECT seq, type, data FROM events WHERE topic = 'conversation/c-1'`);
    expect(ev.map(e => [e.seq, e.type])).toEqual([[6, "message.deleted"]]);
    expect(json(ev[0].data)).toEqual({
      message_id: "m-1",
      conversation_id: "c-1",
      deleted_at: "2026-10-20T12:00:00.000Z",
      server_timestamp: 1790000000000,
      server_seq: 6,
    });
    // Every member's copy is appended in the commit, at its feed's first seq,
    // the same time as the row and its event; the row left owed is the wake.
    const copies = all(
      `SELECT topic, seq, type, data FROM events WHERE topic LIKE 'user/%' ORDER BY topic`,
    );
    expect(copies.map(c => [c.topic, c.seq, c.type])).toEqual([
      ["user/alice/feed", 1, "message.deleted"],
      ["user/user-1/feed", 1, "message.deleted"],
    ]);
    for (const c of copies) expect(json(c.data)).toEqual(json(ev[0].data));
    expect(
      all(`SELECT part, topic, kind, event_type, data FROM fanout_owed WHERE part = '#home'`),
    ).toEqual([
      {
        part: "#home",
        topic: "conversation/c-1",
        kind: "wake",
        event_type: "message.deleted",
        data: "",
      },
    ]);
    expect(
      all(
        `SELECT topic, kind, event_type, data FROM fanout_owed WHERE part != '#home' ORDER BY topic`,
      ),
    ).toEqual([
      // storage-erase, started for the message's files (none here: a run that finds nothing).
      {
        topic: "storage:erase",
        kind: "publish",
        event_type: "storage.erase",
        data: '{"k":"<nonce>"}',
      },
      { topic: "user/alice/feed", kind: "wake", event_type: "message.deleted", data: "" },
      { topic: "user/user-1/feed", kind: "wake", event_type: "message.deleted", data: "" },
    ]);
    expect(json(reads[reads.length - 1][0]?.answer)).toEqual({
      result: { message_id: "m-1", deleted_at: "2026-10-20T12:00:00.000Z", server_seq: 6 },
    });
  });

  test("sent again over the first, it fails whole at its record", () => {
    committed(VECTORS["delete m-1"]);

    expect(run(VECTORS["delete m-1"])).toEqual({
      failedAt: indexOf(VECTORS["delete m-1"], "INSERT INTO idempotency_log"),
      constraint: true,
    });
    // The home event and the two feeds' copies, once.
    expect(all(`SELECT * FROM events`)).toHaveLength(3);
  });
});

describe("the deleted message's files leave the storage network", () => {
  const seedFiles = () =>
    db.exec(`INSERT INTO message_attachments (attachment_id, message_id, attachment_type, file_id,
                                               thumbnail_file_id, pinned_at)
             VALUES ('a-1', 'm-1', 'image', 'f-photo', NULL, 1),
                    ('a-2', 'm-1', 'video', 'f-video', 'f-thumb', 1)`);

  test("its files and thumbnails are queued for a privacy erase and released", () => {
    seedFiles();
    committed(VECTORS["delete m-1"]);

    // MUTATION: not queued — the file stays on the network after the delete.
    expect(all(`SELECT file_id, privacy, cleared FROM file_erasures ORDER BY file_id`)).toEqual([
      { file_id: "f-photo", privacy: 1, cleared: 0 },
      { file_id: "f-thumb", privacy: 1, cleared: 0 },
      { file_id: "f-video", privacy: 1, cleared: 0 },
    ]);
    // Released: the sender's quota drops and no fetch capability is minted again.
    const rows = all(
      `SELECT attachment_id, unpinned_at, thumbnail_unpinned_at FROM message_attachments ORDER BY attachment_id`,
    );
    expect(rows[0].unpinned_at).not.toBeNull();
    expect(rows[1].unpinned_at).not.toBeNull();
    // storage-erase is started at once.
    expect(all(`SELECT topic FROM fanout_owed WHERE event_type = 'storage.erase'`)).toEqual([
      { topic: "storage:erase" },
    ]);
  });

  test("a file the message claimed at its create, not registered yet, is queued too", () => {
    db.exec(`INSERT INTO attachment_files (file_id, attachment_id, message_id, role)
             VALUES ('f-late', 'a-late', 'm-1', 'file'), ('f-late-thumb', 'a-late', 'm-1', 'thumbnail')`);
    committed(VECTORS["delete m-1"]);
    // MUTATION: only the registered rows read — an upload still on its way keeps its file.
    expect(all(`SELECT file_id FROM file_erasures ORDER BY file_id`)).toEqual([
      { file_id: "f-late" },
      { file_id: "f-late-thumb" },
    ]);
  });

  test("a row released earlier keeps its first release time", () => {
    seedFiles();
    db.exec(`UPDATE message_attachments SET unpinned_at = 42 WHERE attachment_id = 'a-1'`);
    committed(VECTORS["delete m-1"]);
    expect(one(`SELECT unpinned_at FROM message_attachments WHERE attachment_id = 'a-1'`)).toEqual({
      unpinned_at: 42,
    });
  });

  test("a delete that finds the message deleted already queues nothing more", () => {
    seedFiles();
    committed(VECTORS["delete m-1"]);
    db.exec(`DELETE FROM file_erasures`);

    committed(VECTORS["delete m-1 later"]);

    expect(all(`SELECT * FROM file_erasures`)).toEqual([]);
  });

  test("a message with no files queues nothing", () => {
    committed(VECTORS["delete m-1"]);
    expect(all(`SELECT * FROM file_erasures`)).toEqual([]);
  });
});

describe("a delete of a message deleted already", () => {
  test("writes nothing — not its own time over the first, no seq, no event, no copy — and is answered done", () => {
    committed(VECTORS["delete m-1"]);
    db.exec(`DELETE FROM fanout_owed`);
    db.exec(`INSERT INTO message_pins (pin_id, conversation_id, message_id, pinned_by, pinned_at)
             VALUES ('pin-2', 'c-1', 'm-1', 'user-1', 't')`);

    const { reads } = committed(VECTORS["delete m-1 later"]);

    expect(one(`SELECT deleted_at, server_seq FROM messages WHERE message_id = 'm-1'`)).toEqual({
      deleted_at: "2026-10-20T12:00:00.000Z",
      server_seq: 6,
    });
    expect(one(`SELECT next_seq FROM event_seq WHERE topic = 'conversation/c-1'`)?.next_seq).toBe(
      6,
    );
    // Only the first delete's event and its two copies; no feed moved again.
    expect(all(`SELECT * FROM events`)).toHaveLength(3);
    expect(
      all(`SELECT topic, next_seq FROM event_seq WHERE topic LIKE 'user/%' ORDER BY topic`),
    ).toEqual([
      { topic: "user/alice/feed", next_seq: 1 },
      { topic: "user/user-1/feed", next_seq: 1 },
    ]);
    expect(all(`SELECT * FROM fanout_owed`)).toEqual([]);
    expect(all(`SELECT pin_id FROM message_pins`)).toEqual([{ pin_id: "pin-2" }]);
    const rec = reads[reads.length - 1][0];
    expect(rec?.applied).toBe(0);
    expect(json(rec?.answer)).toEqual({ result: { message_id: "m-1", already_deleted: true } });
  });
});

describe("the right to delete, judged in the commit", () => {
  const answerOf = (reads: Rows[]) => json(reads[reads.length - 1][0]?.answer);
  beforeEach(() => db.exec(`UPDATE messages SET sender_id = 'alice' WHERE message_id = 'm-1'`));

  test("an admin demoted after the early read deletes nothing of another member's", () => {
    db.exec(`UPDATE conversation_participants SET role = 'MEMBER' WHERE user_id = 'user-1'`);

    const { reads } = committed(VECTORS["delete m-1"]);

    expect(answerOf(reads)).toMatchObject({
      error: { code: "AUTH_FORBIDDEN", details: { reason: "not_sender_or_admin" } },
    });
    expect(
      one(`SELECT deleted_at, encrypted_content FROM messages WHERE message_id = 'm-1'`),
    ).toEqual({
      deleted_at: null,
      encrypted_content: "OLD",
    });
    expect(all(`SELECT type FROM events`)).toEqual([]);
  });

  test("an admin removed from the group deletes nothing either", () => {
    db.exec(`UPDATE conversation_participants SET left_at = 't2' WHERE user_id = 'user-1'`);

    const { reads } = committed(VECTORS["delete m-1"]);

    expect(answerOf(reads)).toMatchObject({
      error: { details: { reason: "not_sender_or_admin" } },
    });
    expect(one(`SELECT deleted_at FROM messages WHERE message_id = 'm-1'`)).toEqual({
      deleted_at: null,
    });
  });

  test("an admin who stands deletes another member's message", () => {
    committed(VECTORS["delete m-1"]);

    expect(one(`SELECT deleted_at FROM messages WHERE message_id = 'm-1'`)).toEqual({
      deleted_at: "2026-10-20T12:00:00.000Z",
    });
  });
});

// The conversation's own events carry the whole message, and a
// public group's member who joins later reads the topic from the start. A
// delete erases the body there too, in its commit: the message's `message.new`
// and `message.edited` become tombstones (oramahost/messageeventerase.go).
describe("the deleted message's body leaves the events log", () => {
  const body = (id: string, seq: number, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      message_id: id,
      conversation_id: "c-1",
      sender_id: "user-1",
      encrypted_content: `BODY-${id}-${seq}`,
      metadata: '{"attachments":[{"key":"K"}]}',
      created_seq: 3,
      server_seq: seq,
      deleted_at: null,
      ...extra,
    });
  beforeEach(() => {
    db.prepare(
      `INSERT INTO events (topic, seq, type, data, server_timestamp) VALUES
         ('conversation/c-1', 3, 'message.new', ?, 1),
         ('conversation/c-1', 4, 'message.edited', ?, 1),
         ('conversation/c-1', 5, 'message.new', ?, 1),
         ('conversation/c-9', 1, 'message.new', ?, 1)`,
    ).run(body("m-1", 3), body("m-1", 4, { is_edited: 1 }), body("m-2", 5), body("m-1", 1));
    // m-1's message.new is at seq 3: its position, the erase's lower bound.
    db.exec(`UPDATE messages SET created_seq = 3 WHERE message_id = 'm-1'`);
  });
  const eventOf = (topic: string, seq: number) =>
    json(one(`SELECT data FROM events WHERE topic = ? AND seq = ?`, topic, seq)?.data);

  test("every event of the message on its topic is a tombstone, at the delete's time", () => {
    committed(VECTORS["delete m-1"]);
    // MUTATION: the erase dropped from the commit - the body is replayed to a joiner.
    for (const seq of [3, 4]) {
      expect(eventOf("conversation/c-1", seq)).toEqual({
        message_id: "m-1",
        conversation_id: "c-1",
        sender_id: "user-1",
        created_seq: 3,
        sent_at: null,
        content_type: null,
        encryption_version: null,
        server_seq: seq,
        server_timestamp: null,
        encrypted_content: "",
        metadata: null,
        deleted_at: "2026-10-20T12:00:00.000Z",
      });
    }
    // Another message, and another topic, untouched.
    // MUTATION: the topic or the message dropped from the erase's condition.
    expect(eventOf("conversation/c-1", 5).encrypted_content).toBe("BODY-m-2-5");
    expect(eventOf("conversation/c-9", 1).encrypted_content).toBe("BODY-m-1-1");
  });

  test("a delete that finds the message deleted erases nothing again, and keeps the first time", () => {
    committed(VECTORS["delete m-1"]);
    committed(VECTORS["delete m-1 later"]);
    expect(eventOf("conversation/c-1", 3).deleted_at).toBe("2026-10-20T12:00:00.000Z");
  });

  test("refused for its right, it erases nothing", () => {
    db.exec(`UPDATE messages SET sender_id = 'alice' WHERE message_id = 'm-1';
             UPDATE conversation_participants SET role = 'MEMBER' WHERE user_id = 'user-1'`);
    committed(VECTORS["delete m-1"]);
    // MUTATION: the erase not held to `applied` - a refused delete blanks the log.
    expect(eventOf("conversation/c-1", 3).encrypted_content).toBe("BODY-m-1-3");
  });
});
