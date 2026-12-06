/**
 * message.pin's commit, EXECUTED.
 *
 * The exact statements serverless/message-pin commits — written to
 * tests/vectors/message-pin-ops.json by its vectors_test.go, which fails when
 * the code stops producing them — run against a real SQLite with
 * db/schema.server.sql.
 *
 * What each case holds is the rule: a message is pinned once — a pin of a
 * message pinned already changes nothing, takes no seq, announces and pushes
 * nothing, and is answered done; the push is a publish of the wake
 * message-push-handler parses, at the pin's seq; a pin id another pin holds
 * fails the commit at the change, and nothing is written.
 *
 * And across deciders (run with message.unpin's vectors): a
 * pin or an unpin is taken only from a decider that knew the last decision on
 * the message's pin, or that made it. A stale one is refused `stale_write`,
 * naming the topic and the seq the pin stands at, and writes nothing — no
 * row, no event, no push, no decision. A message pinned already is told so
 * first, however stale the request.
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
const vectorsOf = (fn: string) =>
  Object.fromEntries(
    (
      JSON.parse(readFileSync(join(ROOT, "tests", "vectors", `${fn}-ops.json`), "utf8")) as {
        name: string;
        ops: Op[];
      }[]
    ).map(v => [v.name, v.ops]),
  );
const VECTORS = vectorsOf("message-pin");
const UNPIN = vectorsOf("message-unpin");

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  // The conversation and its members: every write here is an accepted,
  // current member's, judged in the commit.
  db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, status)
           VALUES ('c-1', 'GROUP', 'user-1', 't', 't', 'ACTIVE');
           INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, acceptance_status)
           VALUES ('c-1:user-1', 'c-1', 'user-1', 'ADMIN', 't', 'ACCEPTED'),
                  ('c-1:user-2', 'c-1', 'user-2', 'MEMBER', 't', 'ACCEPTED');`);
});
afterEach(() => db.close());

type Rows = Record<string, unknown>[];

/** One commit, as the host runs it: every statement in one transaction, rolled
 *  back whole when one fails — and then the index of the one that failed, and
 *  whether it broke a constraint (Orama's CONSTRAINT_VIOLATION). */
function run(ops: Op[]): { reads: Rows[] } | { failedAt: number; constraint: boolean } {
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
      return { failedAt: i, constraint: /constraint failed/.test(String(e)) };
    }
  }
  db.exec("COMMIT");
  return { reads };
}

const committed = (ops: Op[]) => {
  const r = run(ops);
  if ("failedAt" in r) throw new Error(`statement ${r.failedAt} failed`);
  return r.reads;
};
const all = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...(args as never[])) as Rows;
const one = (sql: string, ...args: unknown[]) => all(sql, ...args)[0];
const json = (v: unknown) => JSON.parse(String(v)) as Record<string, unknown>;
/** The answer the commit's own read of its record holds. */
const answer = (reads: Rows[]) => json(reads[reads.length - 1][0]?.answer);

const recordIndex = (ops: Op[]) =>
  ops.findIndex(o => o.sql.includes("INSERT INTO idempotency_log"));

test("a message not pinned yet is pinned at the conversation's seq, announced, and its push owed", () => {
  committed(VECTORS["pin m-1"]);

  expect(all(`SELECT pin_id, message_id, server_seq FROM message_pins`)).toEqual([
    { pin_id: "pin-1", message_id: "m-1", server_seq: 1 },
  ]);
  expect(json(one(`SELECT data FROM events WHERE topic = 'conversation/c-1'`)?.data)).toMatchObject(
    {
      pin_id: "pin-1",
      message_id: "m-1",
      server_seq: 1,
    },
  );
  expect(
    all(`SELECT part, topic, kind, event_type, data FROM fanout_owed WHERE part = '#home'`),
  ).toEqual([
    {
      part: "#home",
      topic: "conversation/c-1",
      kind: "wake",
      event_type: "message.pinned",
      data: "",
    },
  ]);
  const owed = all(`SELECT topic, kind, data FROM fanout_owed WHERE part != '#home'`);
  expect(owed.map(o => `${o.topic}|${o.kind}`)).toEqual(["messages:new|publish"]);
  expect(json(owed[0].data)).toMatchObject({
    kind: "event",
    topic: "messages:new",
    data: {
      topic: "messages:new",
      seq: 1,
      type: "message.new",
      ids: {
        message_id: "pin-1:pin",
        conversation_id: "c-1",
        sender_id: "user-1",
        kind: "message_pinned",
        deep_link_message_id: "m-1",
      },
    },
  });
  expect(all(`SELECT topic FROM event_seq`)).toEqual([{ topic: "conversation/c-1" }]);
});

test("a message pinned already is not pinned again: no seq, no event, no push, and the answer is done", () => {
  db.exec(`INSERT INTO message_pins (pin_id, conversation_id, message_id, pinned_by, pinned_at)
           VALUES ('pin-0', 'c-1', 'm-1', 'user-2', 'earlier')`);

  const reads = committed(VECTORS["pin m-1"]);

  expect(all(`SELECT pin_id FROM message_pins`)).toEqual([{ pin_id: "pin-0" }]);
  expect(all(`SELECT * FROM events`)).toEqual([]);
  expect(all(`SELECT * FROM event_seq`)).toEqual([]);
  expect(all(`SELECT * FROM fanout_owed`)).toEqual([]);
  expect(answer(reads)).toEqual({ result: { pin_id: "pin-1", already_pinned: true } });
});

test("a pin id another pin holds fails the commit at the change, and nothing is written", () => {
  db.exec(`INSERT INTO message_pins (pin_id, conversation_id, message_id, pinned_by, pinned_at)
           VALUES ('pin-1', 'c-other', 'm-9', 'user-3', 'earlier')`);
  const ops = VECTORS["pin m-1"];

  const r = run(ops);

  expect("failedAt" in r && r.constraint).toBe(true);
  expect("failedAt" in r && r.failedAt).toBeGreaterThan(recordIndex(ops));
  expect(all(`SELECT conversation_id FROM message_pins`)).toEqual([{ conversation_id: "c-other" }]);
  expect(all(`SELECT * FROM idempotency_log`)).toEqual([]);
  expect(all(`SELECT * FROM fanout_owed`)).toEqual([]);
});

describe("a message's pin across two deciders", () => {
  const pins = () => all(`SELECT pin_id FROM message_pins WHERE message_id = 'm-1'`);
  const decision = () =>
    all(
      `SELECT kind, entity, field, user_id, device, server_seq FROM state_decisions
        WHERE topic = 'conversation/c-1'`,
    );

  test("B pins offline, A unpins, B comes online: B's pin is refused and the message stays unpinned", () => {
    committed(VECTORS["A pins m-1 at base 0"]);
    committed(UNPIN["A unpins m-1 at base 1"]);
    const owedBefore = all(`SELECT * FROM fanout_owed ORDER BY rowid`);

    const reads = committed(VECTORS["B pins m-1 at base 0"]);

    expect(reads[reads.length - 1][0]).toMatchObject({ applied: 0 });
    expect(answer(reads)).toEqual({
      result: null,
      error: {
        code: "CONFLICT",
        message: "stale_write",
        retryable: false,
        details: {
          reason: "stale_write",
          topic: "conversation/c-1",
          base_seq: 0,
          server_seq: 2,
          restore: null,
        },
      },
    });
    // Nothing of it: no pin, no event, no seq, no push, and A's unpin still the decision.
    expect(pins()).toEqual([]);
    expect(
      all(`SELECT seq, type FROM events WHERE topic = 'conversation/c-1' ORDER BY seq`).map(e => [
        e.seq,
        e.type,
      ]),
    ).toEqual([
      [1, "message.pinned"],
      [2, "message.unpinned"],
    ]);
    expect(all(`SELECT next_seq FROM event_seq WHERE topic = 'conversation/c-1'`)).toEqual([
      { next_seq: 2 },
    ]);
    expect(all(`SELECT * FROM fanout_owed ORDER BY rowid`)).toEqual(owedBefore);
    expect(decision()).toEqual([
      {
        kind: "message-pin",
        entity: "m-1",
        field: "",
        user_id: "user-1",
        device: "did-A",
        server_seq: 2,
      },
    ]);
  });

  test("a decider that had read the last decision is taken, and becomes the decision", () => {
    committed(VECTORS["A pins m-1 at base 0"]);
    committed(UNPIN["A unpins m-1 at base 1"]);

    const reads = committed(VECTORS["B pins m-1 at base 2"]);

    expect(answer(reads)).toEqual({ result: { pin_id: "pin-b2", server_seq: 3 } });
    expect(pins()).toEqual([{ pin_id: "pin-b2" }]);
    expect(decision()).toEqual([expect.objectContaining({ device: "did-B", server_seq: 3 })]);
  });

  test("an unpin is judged the same way: B's, queued before A's pin was seen, is refused and the pin stays", () => {
    committed(VECTORS["A pins m-1 at base 0"]);

    const reads = committed(UNPIN["B unpins m-1 at base 0"]);

    expect(reads[reads.length - 1][0]).toMatchObject({ applied: 0 });
    expect((answer(reads).error as { details: unknown }).details).toMatchObject({
      reason: "stale_write",
      server_seq: 1,
    });
    expect(pins()).toEqual([{ pin_id: "pin-a1" }]);
  });

  test("a decider's own unpin is never held against it, its base below its own pin's seq", () => {
    committed(VECTORS["B pins m-1 at base 0"]);

    // B's own unpin, queued before its pin landed (base 0 < seq 1).
    const reads = committed(UNPIN["B unpins m-1 at base 0"]);

    expect(reads[reads.length - 1][0]).toMatchObject({ applied: 1 });
    expect(pins()).toEqual([]);
    expect(decision()).toEqual([expect.objectContaining({ device: "did-B", server_seq: 2 })]);
  });

  test("a message pinned already is told so first, however stale the pin", () => {
    committed(VECTORS["A pins m-1 at base 0"]);

    const reads = committed(VECTORS["B pins m-1 at base 0"]);

    expect(answer(reads)).toEqual({ result: { pin_id: "pin-b1", already_pinned: true } });
    expect(pins()).toEqual([{ pin_id: "pin-a1" }]);
  });
});

describe("the right to pin or unpin, judged in the commit", () => {
  const pinned = () => all(`SELECT pin_id FROM message_pins`);

  test("in a group, an admin demoted after the early read pins nothing and rings nobody", () => {
    db.exec(`UPDATE conversation_participants SET role = 'MEMBER' WHERE user_id = 'user-1'`);

    const reads = committed(VECTORS["pin m-1"]);

    expect(answer(reads)).toMatchObject({
      error: { code: "AUTH_FORBIDDEN", details: { reason: "not_an_admin" } },
    });
    expect(pinned()).toEqual([]);
    expect(all(`SELECT topic FROM fanout_owed`)).toEqual([]);
  });

  test("in a group, an admin demoted after the early read unpins nothing", () => {
    committed(VECTORS["A pins m-1 at base 0"]);
    db.exec(`UPDATE conversation_participants SET role = 'MEMBER' WHERE user_id = 'user-1'`);

    const reads = committed(UNPIN["A unpins m-1 at base 1"]);

    expect(answer(reads)).toMatchObject({ error: { details: { reason: "not_an_admin" } } });
    expect(pinned()).toEqual([{ pin_id: "pin-a1" }]);
  });

  test("whatever the conversation, a member who is no admin neither pins nor unpins", () => {
    // A DM's pin is a deposit: no participant path is left.
    // MUTATION: a member-only gate brought back for some type of conversation.
    db.exec(`UPDATE conversations SET conversation_type = 'CHANNEL' WHERE conversation_id = 'c-1';
             UPDATE conversation_participants SET role = 'MEMBER'`);

    const reads = committed(VECTORS["pin m-1"]);

    expect(answer(reads)).toMatchObject({
      error: { code: "AUTH_FORBIDDEN", details: { reason: "not_an_admin" } },
    });
    expect(pinned()).toEqual([]);
    for (const op of [...VECTORS["pin m-1"], ...UNPIN["A unpins m-1 at base 1"]]) {
      expect({ sql: op.sql, dm: /DIRECT|user_blocks/.test(op.sql) }).toEqual({
        sql: op.sql,
        dm: false,
      });
    }
  });
});
