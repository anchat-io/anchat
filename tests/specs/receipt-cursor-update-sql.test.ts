/**
 * receipt.cursor.update's commit, EXECUTED.
 *
 * The exact statements serverless/receipt-cursor-update commits — written to
 * tests/vectors/receipt-cursor-update-ops.json by its vectors_test.go, which
 * fails when the code stops producing them — run against a real SQLite with
 * db/schema.server.sql.
 *
 * One commit serves every reader: whether the reader is hidden (Ghost Trail on,
 * no exception for the conversation's group) is decided by its SQL, against the
 * rows seeded here. What each case holds is the rule: the own cursor moves only
 * forward, by position, whoever reads, and the reader's own devices are told on
 * the feed and by the badge sync; the published cursor and the conversation's
 * live copy move only where the reader is not hidden; an advance that moves
 * nothing writes, announces, copies and pushes nothing and takes no seq.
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
      readFileSync(join(ROOT, "tests", "vectors", "receipt-cursor-update-ops.json"), "utf8"),
    ) as {
      name: string;
      ops: Op[];
    }[]
  ).map(v => [v.name, v.ops]),
);
const ADVANCE = VECTORS["advance to 41"];

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at)
           VALUES ('c-1:user-1', 'c-1', 'user-1', 'MEMBER', 't')`);
});
afterEach(() => db.close());

type Rows = Record<string, unknown>[];

/** One commit, as the host runs it: every statement in one transaction, rolled
 *  back whole when one fails. */
function committed(ops: Op[]): Rows[] {
  const reads: Rows[] = [];
  db.exec("BEGIN");
  for (const [i, op] of ops.entries()) {
    try {
      const st = db.prepare(op.sql);
      const args = (op.args ?? []) as never[];
      if (op.kind === "query") reads.push(st.all(...args) as Rows);
      else st.run(...args);
    } catch (e) {
      db.exec("ROLLBACK");
      throw new Error(`statement ${i} failed: ${String(e)}`);
    }
  }
  db.exec("COMMIT");
  return reads;
}

const all = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...(args as never[])) as Rows;
const one = (sql: string, ...args: unknown[]) => all(sql, ...args)[0];
const json = (v: unknown) => JSON.parse(String(v)) as Record<string, unknown>;
/** The answer the commit's own read of its record holds. */
const answer = (reads: Rows[]) => json(reads[reads.length - 1][0]?.answer);

const cursor = () =>
  one(
    `SELECT last_read_message_id, last_read_seq, published_read_message_id, published_read_seq,
            server_seq, last_read_at
       FROM conversation_participants WHERE user_id = 'user-1' AND conversation_id = 'c-1'`,
  );
const setCursor = (id: string | null, seq: number | null, published = false) =>
  db
    .prepare(
      `UPDATE conversation_participants
          SET last_read_message_id = ?, last_read_seq = ?,
              published_read_message_id = CASE WHEN ? THEN ? END,
              published_read_seq = CASE WHEN ? THEN ? END
        WHERE user_id = 'user-1' AND conversation_id = 'c-1'`,
    )
    .run(id, seq, published ? 1 : 0, id, published ? 1 : 0, seq);
const ghostTrail = (on: boolean) =>
  db
    .prepare(
      `INSERT INTO user_settings (user_id, ghost_trail_enabled) VALUES ('user-1', ?)
       ON CONFLICT(user_id) DO UPDATE SET ghost_trail_enabled = excluded.ghost_trail_enabled`,
    )
    .run(on ? 1 : 0);
/** c-1 is a room of the group g-1, where user-1 is a member, excepted or not. */
const roomOfGroup = (excepted: boolean) => {
  db.exec(`INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
           VALUES ('r-1', 'c-1', 'g-1', 'Room', 'user-9', 't')`);
  db.prepare(
    `INSERT INTO conversation_participants
       (participant_id, conversation_id, user_id, role, joined_at, ghost_trail_exempt)
     VALUES ('g-1:user-1', 'g-1', 'user-1', 'MEMBER', 't', ?)`,
  ).run(excepted ? 1 : 0);
};
const events = () => all(`SELECT topic, seq, type FROM events ORDER BY topic`);
const owed = () =>
  all(`SELECT part, topic, kind, event_type, data FROM fanout_owed ORDER BY topic`);

describe("a reader who is not hidden", () => {
  test("moves both cursors, tells the conversation and the feed, and owes the badge sync", () => {
    setCursor("m-3", 30, true);

    const reads = committed(ADVANCE);

    expect(cursor()).toEqual({
      last_read_message_id: "m-5",
      last_read_seq: 41,
      published_read_message_id: "m-5",
      published_read_seq: 41,
      // The membership's axis is not a read's, and no read time is kept.
      server_seq: null,
      last_read_at: null,
    });
    expect(events()).toEqual([
      { topic: "conversation/c-1", seq: 1, type: "receipt.cursor.advanced" },
      { topic: "user/user-1/feed", seq: 1, type: "receipt.cursor.advanced" },
    ]);
    const o = owed();
    expect(o.map(r => `${r.topic}|${r.kind}|${r.part}`)).toEqual([
      "badges:cursor-advanced|publish|",
      "conversation/c-1|wake|",
      "user/user-1/feed|wake|#home",
    ]);
    // The badge sync is the wake cursor-badge-sync parses, at the read's seq on the feed.
    expect(json(o[0].data)).toMatchObject({
      kind: "event",
      topic: "badges:cursor-advanced",
      data: {
        seq: 1,
        type: "receipt.cursor.advanced",
        ids: { user_id: "user-1", conversation_id: "c-1" },
      },
    });
    // The conversation's copy carries the position and never a read time.
    const live = json(one(`SELECT data FROM events WHERE topic = 'conversation/c-1'`)?.data);
    expect(live).toMatchObject({ last_read_message_id: "m-5", last_read_seq: 41 });
    expect(live).not.toHaveProperty("timestamp");
    expect(answer(reads)).toEqual({ result: { advanced: true, server_seq: 1 } });
  });

  test("of a cursor with no position yet counts it as behind", () => {
    setCursor("m-gone", null);

    committed(ADVANCE);

    expect(cursor()).toMatchObject({ last_read_message_id: "m-5", last_read_seq: 41 });
  });

  for (const at of [41, 50]) {
    test(`of a cursor already at ${at} moves nothing, announces nothing, takes no seq, and is answered done`, () => {
      setCursor("m-x", at, true);

      const reads = committed(ADVANCE);

      expect(cursor()).toMatchObject({
        last_read_message_id: "m-x",
        last_read_seq: at,
        published_read_seq: at,
      });
      expect(all(`SELECT * FROM events`)).toEqual([]);
      expect(all(`SELECT * FROM event_seq`)).toEqual([]);
      expect(all(`SELECT * FROM fanout_owed`)).toEqual([]);
      expect(answer(reads)).toEqual({ result: { advanced: false } });
    });
  }
});

describe("a reader hidden by Ghost Trail", () => {
  test("moves the own cursor alone, tells its own devices, and takes no seq on the conversation", () => {
    setCursor("m-3", 30, true);
    ghostTrail(true);

    const reads = committed(ADVANCE);

    // MUTATION: the CASE dropped from the published SET — every peer's next
    // backfill shows the hidden read.
    expect(cursor()).toMatchObject({
      last_read_message_id: "m-5",
      last_read_seq: 41,
      published_read_message_id: "m-3",
      published_read_seq: 30,
    });
    // MUTATION: the home put back on the conversation topic — a seq is taken
    // there for a hidden read and every member sees the gap.
    expect(events()).toEqual([
      { topic: "user/user-1/feed", seq: 1, type: "receipt.cursor.advanced" },
    ]);
    expect(all(`SELECT topic FROM event_seq WHERE topic = 'conversation/c-1'`)).toEqual([]);
    // MUTATION: the badge sync owed only where the reader is not hidden — the
    // account's other devices keep the notifications of a public group read here,
    // the badge never clears.
    const o = owed();
    expect(o.map(r => `${r.topic}|${r.kind}`)).toEqual([
      "badges:cursor-advanced|publish",
      "user/user-1/feed|wake",
    ]);
    expect(json(o[0].data)).toMatchObject({
      data: { seq: 1, ids: { user_id: "user-1", conversation_id: "c-1" } },
    });
    expect(answer(reads)).toEqual({ result: { advanced: true, server_seq: 1 } });
  });

  test("an exception for the group publishes a read made in one of its rooms", () => {
    roomOfGroup(true);
    ghostTrail(true);
    setCursor("m-3", 30, true);

    committed(ADVANCE);

    // MUTATION: the exception looked up on the room's own row — a group
    // exception stops at the group, and the room stays hidden.
    expect(cursor()).toMatchObject({ published_read_message_id: "m-5", published_read_seq: 41 });
    expect(events().map(e => e.topic)).toEqual(["conversation/c-1", "user/user-1/feed"]);
  });

  test("without the exception a room stays hidden", () => {
    roomOfGroup(false);
    ghostTrail(true);
    setCursor("m-3", 30, true);

    committed(ADVANCE);

    expect(cursor()).toMatchObject({ published_read_seq: 30 });
    expect(events().map(e => e.topic)).toEqual(["user/user-1/feed"]);
  });

  test("an exception left with its membership no longer lifts it", () => {
    roomOfGroup(true);
    db.exec(`UPDATE conversation_participants SET left_at = 't2' WHERE conversation_id = 'g-1'`);
    ghostTrail(true);
    setCursor("m-3", 30, true);

    committed(ADVANCE);

    expect(cursor()).toMatchObject({ published_read_seq: 30 });
  });

  test("the flag the commit finds is the one it obeys, not the one at the request", () => {
    setCursor("m-3", 30, true);
    // On before the commit runs: nothing was read before it.
    ghostTrail(true);
    committed(ADVANCE);
    expect(cursor()).toMatchObject({ published_read_seq: 30 });
  });

  test("Ghost Trail turned off publishes nothing until the next read, which publishes where it reaches", () => {
    setCursor("m-3", 30, true);
    ghostTrail(true);
    committed(ADVANCE);

    ghostTrail(false);
    // MUTATION: the published cursor copied from the own one on any later write
    // — the hidden read is handed to peers with no new read.
    expect(cursor()).toMatchObject({ published_read_message_id: "m-3", published_read_seq: 30 });

    // The next read: the same statements, at a further position, under its own key.
    const key = ADVANCE.find(op => op.sql.includes("INSERT INTO idempotency_log"))?.args?.[0];
    const next = JSON.parse(JSON.stringify(ADVANCE).replace(/"m-5"/g, '"m-7"')) as Op[];
    for (const op of next) {
      op.args = op.args?.map(a => (a === 41 ? 47 : a === key ? `${String(key)}-next` : a));
    }
    committed(next);
    expect(cursor()).toMatchObject({ published_read_message_id: "m-7", published_read_seq: 47 });
  });
});

describe("the reader's right, judged in the commit", () => {
  for (const hidden of [false, true]) {
    test(`${hidden ? "hidden" : "visible"}: a member removed after the early read moves no cursor and tells nobody`, () => {
      setCursor("m-3", 30, true);
      ghostTrail(hidden);
      db.exec(`UPDATE conversation_participants SET left_at = 't2' WHERE user_id = 'user-1'`);

      const reads = committed(ADVANCE);

      expect(answer(reads)).toMatchObject({
        error: { code: "AUTH_FORBIDDEN", details: { reason: "not_a_participant" } },
      });
      expect(cursor()).toMatchObject({ last_read_message_id: "m-3", last_read_seq: 30 });
      expect(all(`SELECT topic FROM events`)).toEqual([]);
      expect(all(`SELECT topic FROM fanout_owed`)).toEqual([]);
    });
  }

  test("an invitee still PENDING is no member", () => {
    setCursor("m-3", 30);
    db.exec(
      `UPDATE conversation_participants SET acceptance_status = 'PENDING' WHERE user_id = 'user-1'`,
    );

    const reads = committed(ADVANCE);

    expect(answer(reads)).toMatchObject({ error: { details: { reason: "not_a_participant" } } });
    expect(all(`SELECT topic FROM events`)).toEqual([]);
  });

  test("a cursor not behind is still the quiet `advanced: false`", () => {
    setCursor("m-9", 90);

    expect(answer(committed(ADVANCE))).toEqual({ result: { advanced: false } });
  });
});
