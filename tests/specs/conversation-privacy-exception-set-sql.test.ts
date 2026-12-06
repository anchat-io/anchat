/**
 * conversation.privacy-exception-set's commit, EXECUTED.
 *
 * The exact statements serverless/conversation-privacy-exception-set commits —
 * written to tests/vectors/conversation-privacy-exception-set-ops.json by its
 * vectors_test.go, which fails when the code stops producing them — run
 * against a real SQLite with db/schema.server.sql.
 *
 * What each case holds is the rule: the merge is flag by flag, in the commit —
 * a flag the request leaves out keeps what the row holds as the commit runs,
 * whatever a read before it found; a row with nothing left on is deleted; the
 * feed's event is the row as the commit leaves it; a Ghost Trail change is
 * the conversation's own event at the conversation topic's own seq, stamped
 * there, in the same commit; a write without the Ghost Trail flag touches
 * nothing on the conversation.
 *
 * A grant must have known about the last decision on its flag. The
 * vectors send sender_device_id "ios-b" with base_seq 10; a decision of ANOTHER
 * device above 10 refuses the grant in the commit, for good, and changes and
 * announces nothing; a revoke always applies; a flag already on is not judged;
 * the last decision of every flag the request carries is kept, whatever became
 * of the exception row.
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
      readFileSync(
        join(ROOT, "tests", "vectors", "conversation-privacy-exception-set-ops.json"),
        "utf8",
      ),
    ) as {
      name: string;
      ops: Op[];
    }[]
  ).map(v => [v.name, v.ops]),
);

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.exec(`INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, ghost_trail_exempt)
           VALUES ('conv-1:user-1', 'conv-1', 'user-1', 'MEMBER', 't', 1)`);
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

const setRow = (ghost: number, voice: number, wallet: number) =>
  db
    .prepare(
      `INSERT INTO conversation_privacy_exceptions
         (conversation_id, user_id, ghost_trail_exempt, voice_mask_exempt, wallet_cloak_exempt, updated_at)
       VALUES ('conv-1', 'user-1', ?, ?, ?, 'earlier')`,
    )
    .run(ghost, voice, wallet);
const row = () =>
  one(`SELECT ghost_trail_exempt AS g, voice_mask_exempt AS v, wallet_cloak_exempt AS w
       FROM conversation_privacy_exceptions WHERE conversation_id = 'conv-1' AND user_id = 'user-1'`);
const feedEvent = () => json(one(`SELECT data FROM events WHERE topic = 'user/user-1/feed'`)?.data);

describe("the merge, flag by flag, in the commit", () => {
  test("an old build revoking Ghost Trail keeps the Wallet Cloak exception it never knew", () => {
    setRow(1, 0, 1);

    committed(VECTORS["old build revokes ghost and voice"]);

    expect(row()).toEqual({ g: 0, v: 0, w: 1 });
    expect(feedEvent()).toMatchObject({
      ghost_trail_exempt: 0,
      voice_mask_exempt: 0,
      wallet_cloak_exempt: 1,
      server_seq: 1,
    });
  });

  test("a flag another device changed after this one read the row keeps that device's value", () => {
    // Read as (1, 0, 1); by the commit another device turned Voice Mask on.
    setRow(1, 1, 1);

    committed(VECTORS["revoke wallet"]);

    expect(row()).toEqual({ g: 1, v: 1, w: 0 });
  });

  test("a row with nothing left on is deleted, and the feed is told every flag is off", () => {
    setRow(1, 0, 0);

    committed(VECTORS["old build revokes ghost and voice"]);

    expect(row()).toBeUndefined();
    expect(feedEvent()).toMatchObject({
      ghost_trail_exempt: 0,
      voice_mask_exempt: 0,
      wallet_cloak_exempt: 0,
    });
  });

  test("a grant with no row yet stores only its flag", () => {
    committed(VECTORS["grant voice"]);

    expect(row()).toEqual({ g: 0, v: 1, w: 0 });
  });

  test("records the membership it belongs to — the member's row's seq — and tells the feed", () => {
    db.exec(`UPDATE conversation_participants SET server_seq = 5 WHERE user_id = 'user-1'`);

    committed(VECTORS["grant voice"]);

    // MUTATION: no membership on the exception — a device ends an exception
    // given after a return with the leave before it.
    expect(all(`SELECT member_seq FROM conversation_privacy_exceptions`)).toEqual([
      { member_seq: 5 },
    ]);
    const ev = all(`SELECT data FROM events WHERE type = 'conversation.privacy-exception-set'`);
    expect(JSON.parse(String(ev[0].data)).member_seq).toBe(5);
  });
});

describe("the Ghost Trail half", () => {
  test("is the conversation's own event at its topic's own seq, stamped there, and woken", () => {
    db.exec(`INSERT INTO event_seq (topic, next_seq) VALUES ('conversation/conv-1', 4)`);
    db.exec(`UPDATE conversation_participants SET ghost_trail_exempt = 0`);

    const reads = committed(VECTORS["grant ghost"]);

    expect(
      one(`SELECT ghost_trail_exempt FROM conversation_participants`)?.ghost_trail_exempt,
    ).toBe(1);
    const ev = all(`SELECT topic, seq, type, data FROM events WHERE topic = 'conversation/conv-1'`);
    expect(ev.map(e => [e.seq, e.type])).toEqual([[5, "participant.ghost-trail-exempt-changed"]]);
    expect(json(ev[0].data)).toMatchObject({
      conversation_id: "conv-1",
      user_id: "user-1",
      ghost_trail_exempt: 1,
      server_seq: 5,
    });
    expect(all(`SELECT topic, kind FROM fanout_owed ORDER BY topic`)).toEqual([
      { topic: "conversation/conv-1", kind: "wake" },
      { topic: "user/user-1/feed", kind: "wake" },
    ]);
    // The feed, the write's home, is owed its own wake in the same commit.
    expect(
      all(`SELECT part, topic, kind, event_type, data FROM fanout_owed WHERE part = '#home'`),
    ).toEqual([
      {
        part: "#home",
        topic: "user/user-1/feed",
        kind: "wake",
        event_type: "conversation.privacy-exception-set",
        data: "",
      },
    ]);
    expect(all(`SELECT * FROM commit_marks`)).toEqual([]);
    // The answer is the feed's seq: the private record is the write's home.
    expect(answer(reads)).toEqual({ result: { conversation_id: "conv-1", server_seq: 1 } });
  });

  test("is written for a revoke too", () => {
    setRow(1, 0, 1);

    committed(VECTORS["old build revokes ghost and voice"]);

    expect(
      one(`SELECT ghost_trail_exempt FROM conversation_participants`)?.ghost_trail_exempt,
    ).toBe(0);
    expect(all(`SELECT seq FROM events WHERE topic = 'conversation/conv-1'`)).toEqual([{ seq: 1 }]);
  });

  test("is never written by a request without the Ghost Trail flag", () => {
    setRow(1, 0, 1);

    committed(VECTORS["revoke wallet"]);

    expect(
      one(`SELECT ghost_trail_exempt FROM conversation_participants`)?.ghost_trail_exempt,
    ).toBe(1);
    expect(all(`SELECT * FROM events WHERE topic = 'conversation/conv-1'`)).toEqual([]);
    expect(all(`SELECT * FROM event_seq WHERE topic = 'conversation/conv-1'`)).toEqual([]);
    // Only the feed's own wake is owed — nothing reaches the conversation.
    expect(all(`SELECT part, topic, kind FROM fanout_owed`)).toEqual([
      { part: "#home", topic: "user/user-1/feed", kind: "wake" },
    ]);
  });
});

const decide = (flag: string, device: string, seq: number, granted = 0) =>
  db
    .prepare(
      `INSERT INTO conversation_privacy_decisions
         (conversation_id, user_id, flag, granted, device_id, server_seq)
       VALUES ('conv-1', 'user-1', ?, ?, ?, ?)`,
    )
    .run(flag, granted, device, seq);
const decisions = () =>
  all(
    `SELECT flag, granted, device_id AS device, server_seq AS seq
       FROM conversation_privacy_decisions ORDER BY flag`,
  );

describe("a grant must have known about the last decision on its flag", () => {
  test("a grant above another device's later revoke is refused for good, and changes nothing", () => {
    // Device A (offline) granted from base 10; device B revoked at feed seq 12.
    decide("voice_mask_exempt", "ios-a", 12);

    const reads = committed(VECTORS["grant voice"]);

    // MUTATION: the guard dropped, or its comparison `>` made `<`.
    expect(answer(reads)).toMatchObject({
      error: {
        code: "CONFLICT",
        retryable: false,
        details: { reason: "decided_on_another_device" },
      },
    });
    expect(row()).toBeUndefined();
    expect(all(`SELECT * FROM events`)).toEqual([]);
    expect(all(`SELECT * FROM fanout_owed`)).toEqual([]);
    expect(all(`SELECT * FROM event_seq`)).toEqual([]);
    // The decision it did not know about stands.
    expect(decisions()).toEqual([
      { flag: "voice_mask_exempt", granted: 0, device: "ios-a", seq: 12 },
    ]);
  });

  test("a refused Ghost Trail grant leaves the participant's flag and the conversation alone", () => {
    db.exec(`UPDATE conversation_participants SET ghost_trail_exempt = 0`);
    decide("ghost_trail_exempt", "ios-a", 12);

    committed(VECTORS["grant ghost"]);

    expect(
      one(`SELECT ghost_trail_exempt FROM conversation_participants`)?.ghost_trail_exempt,
    ).toBe(0);
    expect(all(`SELECT * FROM events`)).toEqual([]);
    expect(all(`SELECT * FROM commit_marks`)).toEqual([]);
  });

  test("a decision at or below the grant's base_seq was known to it", () => {
    decide("voice_mask_exempt", "ios-a", 10);

    committed(VECTORS["grant voice"]);

    // MUTATION: `>=` for `>` - a grant that had read exactly that far is refused.
    expect(row()).toEqual({ g: 0, v: 1, w: 0 });
  });

  test("the device's own earlier decision is known to it, whatever its seq", () => {
    decide("voice_mask_exempt", "ios-b", 12);

    committed(VECTORS["grant voice"]);

    // MUTATION: the device comparison dropped - the outbox's own order refuses itself.
    expect(row()).toEqual({ g: 0, v: 1, w: 0 });
  });

  test("a revoke applies whatever another device decided after it", () => {
    setRow(1, 0, 1);
    decide("wallet_cloak_exempt", "ios-a", 99, 1);

    committed(VECTORS["revoke wallet"]);

    // MUTATION: the guard applied to a revoke.
    expect(row()).toEqual({ g: 1, v: 0, w: 0 });
  });

  test("a flag already on is not a grant: nothing is exposed that was not", () => {
    setRow(0, 1, 0);
    decide("voice_mask_exempt", "ios-a", 12, 1);

    const reads = committed(VECTORS["grant voice"]);

    // MUTATION: the stored row not consulted - the user's own grant is refused
    // and rolled back on the device while the server keeps it. The row is on
    // either way; what tells them apart is that the write applied.
    expect(row()).toEqual({ g: 0, v: 1, w: 0 });
    expect(answer(reads)).toEqual({ result: { conversation_id: "conv-1", server_seq: 1 } });
    expect(decisions()).toEqual([
      { flag: "voice_mask_exempt", granted: 1, device: "ios-b", seq: 1 },
    ]);
  });

  test("the guard judges only the flag being granted", () => {
    // Another device's later decision on Voice Mask does not refuse a Ghost Trail grant.
    db.exec(`UPDATE conversation_participants SET ghost_trail_exempt = 0`);
    decide("voice_mask_exempt", "ios-a", 12);

    committed(VECTORS["grant ghost"]);

    expect(row()).toEqual({ g: 1, v: 0, w: 0 });
  });

  test("one refused flag refuses the whole request", () => {
    // The Ghost Trail grant did not know of device A's decision; the Voice Mask
    // revoke riding with it is refused too, because the write is one commit.
    db.exec(`UPDATE conversation_participants SET ghost_trail_exempt = 0`);
    decide("ghost_trail_exempt", "ios-a", 12);
    setRow(0, 1, 0);

    committed(VECTORS["grant ghost and revoke voice"]);

    expect(row()).toEqual({ g: 0, v: 1, w: 0 });
  });
});

describe("the last decision of every flag the request carries is kept", () => {
  test("a grant and a revoke in one request, at the feed's seq, by the device", () => {
    setRow(0, 1, 0);

    committed(VECTORS["grant ghost and revoke voice"]);

    // MUTATION: a flag the request carries not kept, or one it leaves out kept.
    expect(decisions()).toEqual([
      { flag: "ghost_trail_exempt", granted: 1, device: "ios-b", seq: 1 },
      { flag: "voice_mask_exempt", granted: 0, device: "ios-b", seq: 1 },
    ]);
  });

  test("the decision outlives the exception row it ended, and is replaced by the next one", () => {
    setRow(0, 0, 1);

    committed(VECTORS["revoke wallet"]);

    // The row is gone (the list holds exposures only); the memory of how stays.
    expect(row()).toBeUndefined();
    expect(decisions()).toEqual([
      { flag: "wallet_cloak_exempt", granted: 0, device: "ios-b", seq: 1 },
    ]);

    // The vectors share one request key; this is the next decision, not a replay.
    db.exec(`DELETE FROM idempotency_log; DELETE FROM fanout_owed`);
    committed(VECTORS["grant voice"]);

    expect(decisions()).toEqual([
      { flag: "voice_mask_exempt", granted: 1, device: "ios-b", seq: 2 },
      { flag: "wallet_cloak_exempt", granted: 0, device: "ios-b", seq: 1 },
    ]);
  });
});
