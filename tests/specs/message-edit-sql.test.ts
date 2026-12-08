/**
 * message.edit's statements, EXECUTED.
 *
 * serverless/message-edit/vectors_test.go writes the exact commit an edit makes
 * to tests/vectors/message-edit-ops.json, and fails when the code stops
 * producing it; these run that commit against a real SQLite with
 * db/schema.server.sql, failing as the host fails it: whole, at the statement
 * that failed.
 *
 * What each case holds is the rule: an edit lands as a new version at the
 * conversation's next seq, announced and copied with the row as the commit
 * wrote it; an edit of a message deleted meanwhile writes its refusal and
 * nothing else; an edit sent twice commits once. And across the author's
 * devices: an edit is taken only from a device that knew the
 * last edit of the message, or that made it; a stale one is refused
 * `stale_write` and writes nothing, and a deleted message is told
 * message_deleted first.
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
    JSON.parse(readFileSync(join(ROOT, "tests", "vectors", "message-edit-ops.json"), "utf8")) as {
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
                  ('c-1:alice', 'c-1', 'alice', 'MEMBER', 't', 'ACCEPTED'),
                  -- A member the vector's AcceptedMembers answer does not name: the
                  -- copies go to the members the function read before its commit
                  -- (user-1 and alice), whatever the table holds by the time it runs.
                  ('c-1:newcomer', 'c-1', 'newcomer', 'MEMBER', 't', 'ACCEPTED');
           INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, metadata, sent_at,
                                 server_seq, created_seq, version_id, owed_written, reply_to_message_id)
           VALUES ('m-1', 'c-1', 'user-1', 'OLD', '{"reply":"m-0"}', '2026-09-24T11:00:00.000Z',
                   5, 5, 'v0', 1, 'm-0');
           INSERT INTO event_seq (topic, next_seq) VALUES ('conversation/c-1', 5);`);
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

describe("an edit of a message that stands", () => {
  test("lands as a new version at the conversation's next seq, its record holding that seq", () => {
    const { reads } = committed(VECTORS["edit m-1"]);

    expect(
      one(`SELECT encrypted_content, metadata, version_id, sealed_by_device_id, server_seq, created_seq, edited_at
           FROM messages WHERE message_id = 'm-1'`),
    ).toEqual({
      encrypted_content: "AAAA",
      // Absent from the edit: unchanged.
      metadata: '{"reply":"m-0"}',
      version_id: "0123456789abcdef0123456789abcdef",
      sealed_by_device_id: "ios-b",
      server_seq: 6,
      created_seq: 5,
      edited_at: "2026-09-24T12:00:00.000Z",
    });
    expect(json(reads[reads.length - 1][0]?.answer)).toEqual({
      result: { message_id: "m-1", edited_at: "2026-09-24T12:00:00.000Z", server_seq: 6 },
    });
  });

  test("is announced and copied with the row as the commit wrote it, to the members told of it", () => {
    committed(VECTORS["edit m-1"]);

    const ev = all(`SELECT seq, type, data FROM events WHERE topic = 'conversation/c-1'`);
    expect(ev.map(e => [e.seq, e.type])).toEqual([[6, "message.edited"]]);
    const data = json(ev[0].data);
    // The edit's own fields, and every one it does not change, as stored.
    expect(data).toMatchObject({
      message_id: "m-1",
      sender_id: "user-1",
      encrypted_content: "AAAA",
      metadata: '{"reply":"m-0"}',
      reply_to_message_id: "m-0",
      sent_at: "2026-09-24T11:00:00.000Z",
      created_seq: 5,
      version_id: "0123456789abcdef0123456789abcdef",
      server_seq: 6,
    });
    // The copies are appended in the commit, at each feed's first seq; the row
    // each leaves owed is the wake sent after it.
    const copies = all(
      `SELECT topic, seq, type, data FROM events WHERE topic LIKE 'user/%' ORDER BY topic`,
    );
    expect(copies.map(c => [c.topic, c.seq, c.type])).toEqual([
      ["user/alice/feed", 1, "message.edit-notice"],
      ["user/user-1/feed", 1, "message.edit-notice"],
    ]);
    // A NOTICE, NOT THE ROW: the new version and where the
    // message stands, never its body. MUTATION: the edited row back on the feeds.
    for (const c of copies)
      expect(json(c.data)).toEqual({
        message_id: "m-1",
        conversation_id: "c-1",
        version_id: "0123456789abcdef0123456789abcdef",
        edited_at: "2026-09-24T12:00:00.000Z",
        created_seq: 5,
        crypto_model: "archive",
        server_seq: 6,
        server_timestamp: json(c.data).server_timestamp,
      });
    expect(
      all(`SELECT part, topic, kind, event_type, data FROM fanout_owed WHERE part = '#home'`),
    ).toEqual([
      {
        part: "#home",
        topic: "conversation/c-1",
        kind: "wake",
        event_type: "message.edited",
        data: "",
      },
    ]);
    const owed = all(
      `SELECT topic, kind, event_type, data FROM fanout_owed WHERE part != '#home' ORDER BY topic`,
    );
    expect(owed.map(o => [o.topic, o.kind, o.event_type, o.data])).toEqual([
      ["user/alice/feed", "wake", "message.edit-notice", ""],
      ["user/user-1/feed", "wake", "message.edit-notice", ""],
    ]);
  });

  test("with metadata replaces it", () => {
    committed(VECTORS["edit m-1 with metadata"]);
    expect(one(`SELECT metadata FROM messages WHERE message_id = 'm-1'`)?.metadata).toBe(
      '{"mentions":[]}',
    );
  });

  test("sent again over the first, it fails whole at its record", () => {
    committed(VECTORS["edit m-1"]);

    expect(run(VECTORS["edit m-1"])).toEqual({
      failedAt: indexOf(VECTORS["edit m-1"], "INSERT INTO idempotency_log"),
      constraint: true,
    });
    // The home event and the two feeds' copies, once.
    expect(all(`SELECT * FROM events`)).toHaveLength(3);
    expect(one(`SELECT next_seq FROM event_seq WHERE topic = 'conversation/c-1'`)?.next_seq).toBe(
      6,
    );
  });
});

describe("an edit of a message deleted meanwhile", () => {
  test("commits its refusal and nothing else: no body back on the row, no seq, no event, no copy", () => {
    db.exec(
      `UPDATE messages SET deleted_at = 'd', encrypted_content = '' WHERE message_id = 'm-1'`,
    );

    const { reads } = committed(VECTORS["edit m-1"]);

    expect(
      one(
        `SELECT encrypted_content, version_id, server_seq FROM messages WHERE message_id = 'm-1'`,
      ),
    ).toEqual({
      encrypted_content: "",
      version_id: "v0",
      server_seq: 5,
    });
    const rec = reads[reads.length - 1][0];
    expect(rec?.applied).toBe(0);
    expect(json(rec?.answer)).toMatchObject({
      error: { code: "CONFLICT", details: { reason: "message_deleted" } },
    });
    expect(one(`SELECT next_seq FROM event_seq WHERE topic = 'conversation/c-1'`)?.next_seq).toBe(
      5,
    );
    expect(all(`SELECT * FROM events`)).toEqual([]);
    expect(all(`SELECT * FROM fanout_owed`)).toEqual([]);
  });
});

describe("an edit across two devices of its author", () => {
  const recordOf = (reads: Rows[]) => reads[reads.length - 1][0];
  const body = () =>
    one(`SELECT encrypted_content, server_seq FROM messages WHERE message_id = 'm-1'`);

  test("B edits offline, A edits again, B comes online: B's edit is refused and A's text stays", () => {
    // m-1 stands at seq 5; A edits knowing it (seq 6).
    committed(VECTORS["A edits at base 5"]);
    const owedBefore = all(`SELECT * FROM fanout_owed ORDER BY rowid`);

    // B decided on the version at seq 5, never having seen A's.
    const { reads } = committed(VECTORS["B edits at base 5"]);

    expect(recordOf(reads)?.applied).toBe(0);
    expect(json(recordOf(reads)?.answer)).toEqual({
      result: null,
      error: {
        code: "CONFLICT",
        message: "stale_write",
        retryable: false,
        details: {
          reason: "stale_write",
          topic: "conversation/c-1",
          base_seq: 5,
          server_seq: 6,
          restore: null,
        },
      },
    });
    // MUTATION: the decision guard dropped — B's older text lands over A's.
    expect(body()).toEqual({ encrypted_content: "A-TEXT", server_seq: 6 });
    expect(one(`SELECT next_seq FROM event_seq WHERE topic = 'conversation/c-1'`)?.next_seq).toBe(
      6,
    );
    expect(all(`SELECT seq FROM events WHERE topic = 'conversation/c-1'`)).toEqual([{ seq: 6 }]);
    expect(all(`SELECT * FROM fanout_owed ORDER BY rowid`)).toEqual(owedBefore);
    expect(all(`SELECT kind, entity, field, device, server_seq FROM state_decisions`)).toEqual([
      { kind: "message-edit", entity: "m-1", field: "", device: "did-A", server_seq: 6 },
    ]);
  });

  test("a device that had read the last edit is taken, and becomes the decision", () => {
    committed(VECTORS["A edits at base 5"]);

    const { reads } = committed(VECTORS["B edits at base 6"]);

    expect(recordOf(reads)?.applied).toBe(1);
    expect(body()).toEqual({ encrypted_content: "B-KNEW", server_seq: 7 });
  });

  test("a device's own edits are never held against it: two in a row, the second at the first's base", () => {
    committed(VECTORS["A edits at base 5"]);

    const { reads } = committed(VECTORS["A edits again at base 5"]);

    expect(recordOf(reads)?.applied).toBe(1);
    expect(body()).toEqual({ encrypted_content: "A-AGAIN", server_seq: 7 });
  });

  test("a stale edit of a message deleted since is told message_deleted, the final fact, first", () => {
    committed(VECTORS["A edits at base 5"]);
    db.exec(
      `UPDATE messages SET deleted_at = 'd', encrypted_content = '' WHERE message_id = 'm-1'`,
    );

    const { reads } = committed(VECTORS["B edits at base 5"]);

    expect(recordOf(reads)?.applied).toBe(0);
    // MUTATION: the CASE's branches swapped — a deleted message told stale.
    expect(json(recordOf(reads)?.answer)).toMatchObject({
      error: { code: "CONFLICT", details: { reason: "message_deleted" } },
    });
  });
});

describe("only an accepted, current member edits", () => {
  const refusedFor = (reason: string) => ({
    result: null,
    error: { code: "AUTH_FORBIDDEN", message: reason, retryable: false, details: { reason } },
  });
  const untouched = () => {
    expect(
      one(`SELECT encrypted_content, server_seq FROM messages WHERE message_id = 'm-1'`),
    ).toEqual({
      encrypted_content: "OLD",
      server_seq: 5,
    });
    expect(all(`SELECT * FROM events`)).toEqual([]);
    expect(all(`SELECT applied FROM idempotency_log`)).toEqual([{ applied: 0 }]);
  };

  test("an author removed from the group is refused, and the message keeps what it said", () => {
    db.exec(
      `UPDATE conversation_participants SET left_at = 't2' WHERE participant_id = 'c-1:user-1'`,
    );

    const { reads } = committed(VECTORS["edit m-1"]);

    // MUTATION: no membership in the guard — a removed member rewrites what
    // the group reads.
    expect(json(reads[reads.length - 1][0]?.answer)).toEqual(refusedFor("not_a_participant"));
    untouched();
  });

  test("in a read-only room, a member's edit of their own message is refused; the group's admin's lands", () => {
    // c-1 becomes a room of g-1, closed to members.
    db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, status)
             VALUES ('g-1', 'GROUP', 'user-9', 't', 't', 'ACTIVE');
             INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
             VALUES ('g-1:user-1', 'g-1', 'user-1', 'MEMBER', 't', 'ACCEPTED');
             INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at, posting_admins_only)
             VALUES ('room-1', 'c-1', 'g-1', 'Announcements', 'user-9', 't', 1);`);

    const { reads } = committed(VECTORS["edit m-1"]);

    // MUTATION: the posting rule left out of the edit's guard — a member
    // rewrites a day-old message into an announcement.
    expect(json(reads[reads.length - 1][0]?.answer)).toEqual({
      result: null,
      error: {
        code: "ROOM_READ_ONLY",
        message: "posting_admins_only",
        retryable: false,
        details: { reason: "posting_admins_only" },
      },
    });
    untouched();

    db.exec(`DELETE FROM idempotency_log;
             UPDATE conversation_participants SET role = 'ADMIN' WHERE participant_id = 'g-1:user-1'`);
    committed(VECTORS["edit m-1"]);
    expect(one(`SELECT encrypted_content FROM messages WHERE message_id = 'm-1'`)).toEqual({
      encrypted_content: "AAAA",
    });
  });

  describe("the read before the commit names a read-only room to a member alone", () => {
    const [read] = VECTORS["the author read of m-1"];
    const answer = () => all(read.sql, ...(read.args ?? []));
    const room = (flag: number, groupRole: string | null) => {
      db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, status)
               VALUES ('g-1', 'GROUP', 'user-9', 't', 't', 'ACTIVE');
               INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at, posting_admins_only)
               VALUES ('room-1', 'c-1', 'g-1', 'Announcements', 'user-9', 't', ${flag});`);
      if (groupRole) {
        db.exec(`INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
                 VALUES ('g-1:user-1', 'g-1', 'user-1', '${groupRole}', 't', 'ACCEPTED')`);
      }
    };

    test("a member of a read-only room: read only", () => {
      room(1, "MEMBER");
      expect(answer()).toEqual([{ sender_id: "user-1", read_only: 1 }]);
    });

    test("the group's admin: may edit", () => {
      room(1, "ADMIN");
      expect(answer()).toEqual([{ sender_id: "user-1", read_only: 0 }]);
    });

    test("an author no longer in the room: not read only, so the commit names them not a participant", () => {
      room(1, "MEMBER");
      db.exec(
        `UPDATE conversation_participants SET left_at = 't2' WHERE participant_id = 'c-1:user-1'`,
      );
      // MUTATION: the membership dropped from the read — a removed member is
      // told "read only" and keeps the room on their phone.
      expect(answer()).toEqual([{ sender_id: "user-1", read_only: 0 }]);
    });

    test("a room open to members, and a conversation that is no room: may edit", () => {
      expect(answer()).toEqual([{ sender_id: "user-1", read_only: 0 }]);
      room(0, "MEMBER");
      expect(answer()).toEqual([{ sender_id: "user-1", read_only: 0 }]);
    });
  });

  test("no statement of the edit names a DM or a person's block", () => {
    // MUTATION: a DIRECT branch or a block read back in the commit — a DM has
    // no server row, and a person's block is the blocker's own record.
    for (const op of VECTORS["edit m-1"]) {
      expect({ sql: op.sql, dm: /DIRECT|user_blocks/.test(op.sql) }).toEqual({
        sql: op.sql,
        dm: false,
      });
    }
  });
});
