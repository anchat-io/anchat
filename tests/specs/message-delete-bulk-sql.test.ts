/**
 * message.delete-bulk's statements, EXECUTED.
 *
 * serverless/message-delete-bulk/vectors_test.go writes the exact commit a bulk
 * deletion makes to tests/vectors/message-delete-bulk-ops.json, and fails when
 * the code stops producing it; these run that commit against a real SQLite with
 * db/schema.server.sql, failing as the host fails it: whole, at the statement
 * that failed.
 *
 * The vector's request: m1 and m2, found deletable before the commit; alice is
 * told of both, and so is bob: every accepted member is. What
 * each case holds is the rule: the deletion announces the rows it stamped;
 * each member is owed one copy naming their own messages among them, and a
 * member with none is owed nothing; messages all gone write nothing; a
 * deletion sent twice commits once.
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
      readFileSync(join(ROOT, "tests", "vectors", "message-delete-bulk-ops.json"), "utf8"),
    ) as { name: string; ops: Op[] }[]
  ).map(v => [v.name, v.ops]),
);
const DELETE = VECTORS["delete m1 m2"];

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, status)
           VALUES ('c-1', 'GROUP', 'user-1', 't', 't', 'ACTIVE');
           INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at, server_seq, created_seq)
           VALUES ('m1', 'c-1', 'user-1', 'ONE', 't', 3, 3), ('m2', 'c-1', 'user-1', 'TWO', 't', 7, 7),
                  -- another conversation's message at the very seq this deletion will stamp
                  ('x9', 'c-9', 'user-1', 'NINE', 't', 11, 11);
           INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at, server_seq, created_seq, deleted_at)
           VALUES ('m3', 'c-1', 'user-1', '', 't', 9, 2, 'earlier');
           INSERT INTO event_seq (topic, next_seq) VALUES ('conversation/c-1', 10);
           INSERT INTO message_pins (pin_id, conversation_id, message_id, pinned_by, pinned_at)
           VALUES ('pin-1', 'c-1', 'm1', 'user-1', 't');`);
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

const deletedBy = (other: string, id: string) =>
  db.exec(
    `UPDATE messages SET deleted_at = '${other}', encrypted_content = '', server_seq = 10 WHERE message_id = '${id}'`,
  );
/** The copies the commit appended to the members' feeds, by feed. */
const copies = () =>
  Object.fromEntries(
    all(`SELECT topic, data FROM events WHERE topic LIKE 'user/%' ORDER BY topic`).map(o => [
      o.topic,
      json(o.data).message_ids,
    ]),
  );
/** What is left owed after the commit: one wake per copy appended, nothing else. */
/** The members' copies owed — the conversation's own wake (part '#home') apart. */
/** The members' copies owed (the erase kick, a publish, is read on its own: `kick`). */
const owed = () =>
  all(
    `SELECT topic, kind, event_type, data FROM fanout_owed
      WHERE part != '#home' AND kind != 'publish' ORDER BY topic`,
  );
const kick = () =>
  all(
    `SELECT topic, event_type FROM fanout_owed WHERE kind = 'publish' AND topic = 'storage:erase'`,
  );
const homeWake = () =>
  all(`SELECT part, topic, kind, event_type, data FROM fanout_owed WHERE part = '#home'`);

describe("the deleted messages' files leave the storage network", () => {
  test("the files of the messages this deletion stamped are queued and released, no other", () => {
    db.exec(`INSERT INTO message_attachments (attachment_id, message_id, attachment_type, file_id, thumbnail_file_id)
             VALUES ('a1', 'm1', 'image', 'f1', NULL), ('a2', 'm2', 'video', 'f2', 't2'),
                    ('a3', 'm3', 'image', 'f3', NULL), ('a9', 'x9', 'image', 'f9', NULL)`);
    committed(DELETE);
    // MUTATION: not queued — the files stay on the network after the delete.
    expect(all(`SELECT file_id, privacy FROM file_erasures ORDER BY file_id`)).toEqual([
      { file_id: "f1", privacy: 1 },
      { file_id: "f2", privacy: 1 },
      { file_id: "t2", privacy: 1 },
    ]);
    expect(
      all(
        `SELECT attachment_id FROM message_attachments WHERE unpinned_at IS NOT NULL ORDER BY attachment_id`,
      ),
    ).toEqual([{ attachment_id: "a1" }, { attachment_id: "a2" }]);
    // storage-erase started at once.
    expect(kick()).toEqual([{ topic: "storage:erase", event_type: "storage.erase" }]);
  });

  test("a file a message claimed at its create, not registered yet, is queued too", () => {
    db.exec(`INSERT INTO attachment_files (file_id, attachment_id, message_id, role)
             VALUES ('f-late', 'a-late', 'm2', 'file'), ('f-other', 'a-other', 'x9', 'file')`);
    committed(DELETE);
    // MUTATION: only the registered rows read — an upload still on its way keeps its file.
    expect(all(`SELECT file_id FROM file_erasures ORDER BY file_id`)).toEqual([
      { file_id: "f-late" },
    ]);
  });
});

describe("a bulk deletion", () => {
  test("deletes and unpins at one seq, announces those rows, and owes each member their own", () => {
    const { reads } = committed(DELETE);

    expect(
      all(
        `SELECT message_id, deleted_at, server_seq FROM messages WHERE conversation_id = 'c-1' ORDER BY message_id`,
      ),
    ).toEqual([
      { message_id: "m1", deleted_at: "2026-10-20T12:00:00.000Z", server_seq: 11 },
      { message_id: "m2", deleted_at: "2026-10-20T12:00:00.000Z", server_seq: 11 },
      { message_id: "m3", deleted_at: "earlier", server_seq: 9 },
    ]);
    expect(all(`SELECT * FROM message_pins`)).toEqual([]);
    const ev = all(`SELECT seq, type, data FROM events WHERE topic = 'conversation/c-1'`);
    expect(ev.map(e => [e.seq, e.type])).toEqual([[11, "messages.deleted"]]);
    expect(json(ev[0].data)).toEqual({
      conversation_id: "c-1",
      message_ids: ["m1", "m2"],
      deleted_at: "2026-10-20T12:00:00.000Z",
      server_timestamp: expect.any(Number),
      server_seq: 11,
    });
    expect(copies()).toEqual({ "user/alice/feed": ["m1", "m2"], "user/bob/feed": ["m1", "m2"] });
    for (const o of all(`SELECT seq, type, data FROM events WHERE topic LIKE 'user/%'`)) {
      expect([o.seq, o.type]).toEqual([1, "messages.deleted"]);
      expect(json(o.data)).toMatchObject({
        conversation_id: "c-1",
        deleted_at: "2026-10-20T12:00:00.000Z",
        server_seq: 11,
      });
    }
    expect(owed()).toEqual([
      { topic: "user/alice/feed", kind: "wake", event_type: "messages.deleted", data: "" },
      { topic: "user/bob/feed", kind: "wake", event_type: "messages.deleted", data: "" },
    ]);
    expect(homeWake()).toEqual([
      {
        part: "#home",
        topic: "conversation/c-1",
        kind: "wake",
        event_type: "messages.deleted",
        data: "",
      },
    ]);
    expect(json(reads[reads.length - 1][0]?.answer)).toEqual({
      result: {
        deleted: ["m1", "m2"],
        already_deleted: ["m3"],
        server_timestamp: 1790000000000,
        server_seq: 11,
      },
    });
  });

  test("a message another deleted in between is not announced again, nor told to anyone", () => {
    deletedBy("other", "m1");

    committed(DELETE);

    expect(one(`SELECT deleted_at, server_seq FROM messages WHERE message_id = 'm1'`)).toEqual({
      deleted_at: "other",
      server_seq: 10,
    });
    expect(
      json(one(`SELECT data FROM events WHERE topic = 'conversation/c-1'`)?.data).message_ids,
    ).toEqual(["m2"]);
    expect(copies()).toEqual({ "user/alice/feed": ["m2"], "user/bob/feed": ["m2"] });
  });

  test("every member is owed the messages it deleted, and none of the ones another did", () => {
    deletedBy("other", "m2");

    committed(DELETE);

    expect(copies()).toEqual({ "user/alice/feed": ["m1"], "user/bob/feed": ["m1"] });
    expect(owed().map(o => o.topic)).toEqual(["user/alice/feed", "user/bob/feed"]);
  });

  test("of messages all deleted first by another writes nothing, and is answered gone", () => {
    deletedBy("other", "m1");
    deletedBy("other", "m2");

    const { reads } = committed(DELETE);

    expect(one(`SELECT next_seq FROM event_seq WHERE topic = 'conversation/c-1'`)?.next_seq).toBe(
      10,
    );
    expect(all(`SELECT * FROM events`)).toEqual([]);
    expect(all(`SELECT * FROM fanout_owed`)).toEqual([]);
    expect(all(`SELECT pin_id FROM message_pins`)).toEqual([{ pin_id: "pin-1" }]);
    const rec = reads[reads.length - 1][0];
    expect(rec?.applied).toBe(0);
    expect(json(rec?.answer)).toEqual({
      result: { deleted: [], already_deleted: ["m3", "m1", "m2"], server_timestamp: 1790000000000 },
    });
  });

  test("sent again over the first, it fails whole at its record", () => {
    committed(DELETE);

    expect(run(DELETE)).toEqual({
      failedAt: indexOf(DELETE, "INSERT INTO idempotency_log"),
      constraint: true,
    });
    // The home event and the two feeds' copies, once — owed with the
    // conversation's own wake, once.
    expect(all(`SELECT * FROM events`)).toHaveLength(3);
    // Two copies, the home wake and the erase kick.
    expect(all(`SELECT * FROM fanout_owed`)).toHaveLength(4);
  });
});

// Each deleted message's body leaves the events log in the
// deletion's commit (oramahost/messageeventerase.go); one deleted earlier by
// another keeps its own erase.
describe("the deleted messages' bodies leave the events log", () => {
  const body = (id: string, seq: number, deletedAt: string | null = null) =>
    JSON.stringify({
      message_id: id,
      conversation_id: "c-1",
      sender_id: "user-1",
      encrypted_content: deletedAt ? "" : `BODY-${id}`,
      metadata: deletedAt ? null : '{"k":1}',
      server_seq: seq,
      deleted_at: deletedAt,
    });
  test("m1 and m2 become tombstones; another topic and an earlier erase are untouched", () => {
    db.prepare(
      `INSERT INTO events (topic, seq, type, data, server_timestamp) VALUES
         ('conversation/c-1', 3, 'message.new', ?, 1),
         ('conversation/c-1', 7, 'message.new', ?, 1),
         ('conversation/c-1', 8, 'message.edited', ?, 1),
         ('conversation/c-1', 4, 'message.edited', ?, 1),
         ('conversation/c-9', 11, 'message.new', ?, 1)`,
    ).run(body("m1", 3), body("m2", 7), body("m2", 8), body("m1", 4, "earlier"), body("x9", 11));
    committed(DELETE);
    const ev = (topic: string, seq: number) =>
      JSON.parse(
        String(
          (
            db.prepare(`SELECT data FROM events WHERE topic = ? AND seq = ?`).get(topic, seq) as {
              data: string;
            }
          ).data,
        ),
      ) as Record<string, unknown>;
    // MUTATION: the erase dropped - the bodies stay in the log for a joiner.
    for (const seq of [3, 7, 8]) {
      expect(ev("conversation/c-1", seq)).toMatchObject({
        encrypted_content: "",
        metadata: null,
        deleted_at: expect.any(String),
      });
    }
    // An event of m1 erased earlier keeps its first time.
    // MUTATION: the `deleted_at IS NULL` term dropped - it is stamped again with this one.
    expect(ev("conversation/c-1", 4).deleted_at).toBe("earlier");
    expect(ev("conversation/c-9", 11).encrypted_content).toBe("BODY-x9");
  });
});
