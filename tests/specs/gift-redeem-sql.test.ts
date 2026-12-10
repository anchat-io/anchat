/**
 * subscription.gift-redeem's commit, EXECUTED.
 *
 * The exact statements serverless/subscription-gift-redeem commits — written to
 * tests/vectors/gift-redeem-ops.json by its vectors_test.go, which fails when the
 * code stops producing them — run against a real SQLite with
 * db/schema.server.sql, a commit failing as the host fails it: whole, at the
 * statement that failed. What each case holds is the rule:
 *
 *  - a redemption writes the redemption, the count, a GIFT row, its event and the
 *    announcement of the tier change, in one commit;
 *  - two accounts racing for the last use of a code: exactly one wins, the other
 *    is refused GIFT_CODE_EXHAUSTED and writes nothing;
 *  - a revoked, expired or used-up code, and one this account redeemed, is refused
 *    by its own name inside the commit (the race the reads missed);
 *  - the count's statement holds the limit by itself;
 *  - the row extends what is active exactly as a payment does.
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
interface Vector {
  name: string;
  hash: string;
  ops: Op[];
}
const VECTORS = Object.fromEntries(
  (
    JSON.parse(
      readFileSync(join(ROOT, "tests", "vectors", "gift-redeem-ops.json"), "utf8"),
    ) as Vector[]
  ).map(v => [v.name, v]),
);
const CAROL_A = VECTORS["carol redeems A"];
const DAVE_A = VECTORS["dave redeems A"];
const CAROL_B = VECTORS["carol redeems B"];

// The clock the vectors were made at; the guard compares a code's expiry with it.
const NOW = 1761213600000;
const DAY = 86400000;

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});
afterEach(() => db.close());

type Rows = Record<string, unknown>[];
const all = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...(args as never[])) as Rows;
const one = (sql: string, ...args: unknown[]) => all(sql, ...args)[0];
const json = (v: unknown) => JSON.parse(String(v)) as Record<string, any>;

function code(
  v: Vector,
  tier: string,
  period: string,
  o: { max?: number; used?: number; expires?: number; revoked?: number | null } = {},
): void {
  db.prepare(
    `INSERT INTO gift_codes (code_hash, tier, period, max_redemptions, redeemed_count, expires_at, revoked_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    v.hash,
    tier,
    period,
    o.max ?? 1,
    o.used ?? 0,
    o.expires ?? NOW + DAY,
    o.revoked ?? null,
    NOW,
  );
}

/** A line as its writer makes it: access_until is the expiry, a CRYPTO line's 7 days later. */
function sub(id: string, user: string, tier: string, source: string, expires: string | null): void {
  db.prepare(
    `INSERT INTO subscriptions (subscription_id, user_id, tier, source, starts_at, expires_at, access_until,
       auto_renew, store_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, 't', ?,
       CASE WHEN ? IS NULL THEN NULL WHEN ? = 'CRYPTO' THEN datetime(?, '+7 days') ELSE ? END,
       CASE WHEN ? IN ('APPLE', 'GOOGLE') THEN 1 END,
       CASE WHEN ? IN ('APPLE', 'GOOGLE') THEN 'store-' || ? END, 't', 't')`,
  ).run(id, user, tier, source, expires, expires, source, expires, expires, source, source, id);
}

const at = (modifier: string) =>
  (db.prepare(`SELECT datetime('now', ?) AS d`).get(modifier) as { d: string }).d;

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
const committed = (v: Vector) => {
  const r = run(v.ops);
  if ("failedAt" in r) throw new Error(`statement ${r.failedAt} failed`);
  return r;
};
/** The record the commit read back: applied, and the answer it holds. */
const record = (reads: Rows[]) => {
  const r = reads[reads.length - 1][0];
  return { applied: r.applied, answer: json(r.answer) };
};
const untouched = (user: string) => {
  expect(all(`SELECT * FROM gift_redemptions WHERE user_id = ?`, user)).toEqual([]);
  expect(all(`SELECT * FROM subscriptions WHERE user_id = ?`, user)).toEqual([]);
  expect(all(`SELECT * FROM events WHERE topic = ?`, `user/${user}/account`)).toEqual([]);
};

describe("a redemption", () => {
  test("writes the redemption, the count, a GIFT row, its event and the tier announcement in one commit", () => {
    code(CAROL_A, "VIP", "6mo");
    // A contact who must hear that carol's tier moved.
    db.exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
             VALUES ('dm', 'DIRECT', 'carol', 't', 't');
             INSERT INTO conversation_participants (participant_id, conversation_id, user_id, acceptance_status, joined_at)
             VALUES ('dm:carol', 'dm', 'carol', 'ACCEPTED', 't'), ('dm:erin', 'dm', 'erin', 'ACCEPTED', 't')`);

    const { reads } = committed(CAROL_A);

    expect(all(`SELECT code_hash, user_id, redeemed_at FROM gift_redemptions`)).toEqual([
      { code_hash: CAROL_A.hash, user_id: "carol", redeemed_at: NOW },
    ]);
    expect(one(`SELECT redeemed_count FROM gift_codes`)).toEqual({ redeemed_count: 1 });
    const row = one(`SELECT * FROM subscriptions`);
    expect(row).toMatchObject({
      subscription_id: `sub_gift_carol_${CAROL_A.hash.slice(0, 32)}`,
      user_id: "carol",
      tier: "VIP",
      source: "GIFT",
      payment_tx_signature: null,
    });
    // 180 days from now (the period of 6mo), from the database's own clock.
    expect(row.expires_at).toBe(at("+180 days"));

    const ev = all(`SELECT seq, type, data FROM events WHERE topic = 'user/carol/account'`);
    expect(ev.map(e => [e.seq, e.type])).toEqual([[1, "subscription.created"]]);
    expect(json(ev[0].data)).toMatchObject({
      subscription_id: row.subscription_id,
      user_id: "carol",
      tier: "VIP",
      source: "GIFT",
      expires_at: row.expires_at,
      payment_tx_signature: null,
      payment_period: null,
      server_seq: 1,
    });
    // The announcement: carol's own feed and her contact's, no tier in it.
    for (const feed of ["user/carol/feed", "user/erin/feed"]) {
      const f = all(`SELECT type, data FROM events WHERE topic = ?`, feed);
      expect(f.map(e => [e.type, json(e.data)])).toEqual([
        ["user.tier_changed", { user_id: "carol" }],
      ]);
    }
    // Its wake is owed in the commit, with the account's own.
    expect(
      all(`SELECT part, topic, kind FROM fanout_owed WHERE kind = 'wake' ORDER BY topic`).some(
        r => r.topic === "user/carol/account",
      ),
    ).toBe(true);
    const rec = record(reads);
    expect(rec.applied).toBe(1);
    expect(rec.answer.result).toMatchObject({
      tier: "VIP",
      period: "6mo",
      days: 180,
      source: "GIFT",
    });
  });

  test("a code for each tier and period grants exactly that", () => {
    code(CAROL_B, "PREMIUM", "1mo");
    committed(CAROL_B);
    expect(one(`SELECT tier, source, expires_at FROM subscriptions`)).toEqual({
      tier: "PREMIUM",
      source: "GIFT",
      expires_at: at("+30 days"),
    });
  });

  test("sent again over the first, it fails whole at its record", () => {
    code(CAROL_A, "VIP", "6mo", { max: 5 });
    committed(CAROL_A);
    const r = run(CAROL_A.ops);
    expect("failedAt" in r && r.constraint).toBe(true);
    expect(one(`SELECT redeemed_count FROM gift_codes`)).toEqual({ redeemed_count: 1 });
    expect(all(`SELECT * FROM subscriptions`)).toHaveLength(1);
  });
});

describe("two accounts racing for the last use", () => {
  test("exactly one wins; the other is refused GIFT_CODE_EXHAUSTED and writes nothing", () => {
    code(CAROL_A, "VIP", "6mo", { max: 1 });

    const first = committed(CAROL_A);
    const second = committed(DAVE_A);

    expect(record(first.reads).applied).toBe(1);
    const refused = record(second.reads);
    // MUTATION: the guard's count dropped — both win and the count passes the limit.
    expect(refused.applied).toBe(0);
    expect(refused.answer.error).toMatchObject({ code: "GIFT_CODE_EXHAUSTED" });
    expect(one(`SELECT redeemed_count FROM gift_codes`)).toEqual({ redeemed_count: 1 });
    untouched("dave");
    expect(all(`SELECT * FROM gift_redemptions`)).toHaveLength(1);
    // The refused commit announced nothing to dave's contacts.
    expect(all(`SELECT * FROM events WHERE topic = 'user/dave/feed'`)).toEqual([]);
  });

  test("a code of three uses serves three accounts and refuses the fourth", () => {
    code(CAROL_A, "VIP", "6mo", { max: 3, used: 2 });
    expect(record(committed(CAROL_A).reads).applied).toBe(1);
    expect(record(committed(DAVE_A).reads).answer.error).toMatchObject({
      code: "GIFT_CODE_EXHAUSTED",
    });
  });

  test("the count's own statement holds the limit, whatever the guard said", () => {
    code(CAROL_A, "VIP", "6mo", { max: 1, used: 1 });
    // A record that says the write applied, as a guard that wrongly held would leave.
    const update = CAROL_A.ops.find(o => o.sql.includes("UPDATE gift_codes"))!;
    const key = update.args![update.args!.length - 1];
    db.prepare(
      `INSERT INTO idempotency_log (key, op, request_digest, applied, server_seq, answer, created_at)
       VALUES (?, 'x', 'd', 1, 1, '{}', 0)`,
    ).run(key as never);
    // MUTATION: `redeemed_count < max_redemptions` dropped from the statement.
    db.prepare(update.sql).run(...(update.args as never[]));
    expect(one(`SELECT redeemed_count FROM gift_codes`)).toEqual({ redeemed_count: 1 });
  });
});

describe("a refusal inside the commit is named and writes nothing", () => {
  const cases: [string, () => void, string][] = [
    [
      "a revoked code",
      () => code(CAROL_A, "VIP", "6mo", { revoked: NOW - 1 }),
      "GIFT_CODE_REVOKED",
    ],
    ["an expired code", () => code(CAROL_A, "VIP", "6mo", { expires: NOW }), "GIFT_CODE_EXPIRED"],
    [
      "a used-up code",
      () => code(CAROL_A, "VIP", "6mo", { max: 2, used: 2 }),
      "GIFT_CODE_EXHAUSTED",
    ],
    [
      "a code this account redeemed",
      () => {
        code(CAROL_A, "VIP", "6mo", { max: 2, used: 1 });
        db.prepare(`INSERT INTO gift_redemptions VALUES (?, 'carol', ?)`).run(
          CAROL_A.hash,
          NOW - 5,
        );
      },
      "GIFT_CODE_ALREADY_REDEEMED",
    ],
    ["a code that does not exist", () => undefined, "GIFT_CODE_UNKNOWN"],
  ];
  test.each(cases)("%s", (_name, seed, want) => {
    seed();
    const before = one(`SELECT COUNT(*) AS n FROM gift_redemptions`);
    const { reads } = committed(CAROL_A);
    const rec = record(reads);
    expect(rec.applied).toBe(0);
    expect(rec.answer.error).toMatchObject({ code: want });
    expect(one(`SELECT COUNT(*) AS n FROM gift_redemptions`)).toEqual(before);
    expect(all(`SELECT * FROM subscriptions`)).toEqual([]);
    expect(all(`SELECT * FROM events`)).toEqual([]);
  });

  test("an already-redeemed code that is also used up is told it is already the account's", () => {
    code(CAROL_A, "VIP", "6mo", { max: 1, used: 1 });
    db.prepare(`INSERT INTO gift_redemptions VALUES (?, 'carol', ?)`).run(CAROL_A.hash, NOW - 5);
    expect(record(committed(CAROL_A).reads).answer.error).toMatchObject({
      code: "GIFT_CODE_ALREADY_REDEEMED",
    });
  });

  test("a revoked code is refused the moment it is revoked, before it is used up", () => {
    code(CAROL_A, "VIP", "6mo", { max: 5, used: 5, revoked: NOW - 1 });
    expect(record(committed(CAROL_A).reads).answer.error).toMatchObject({
      code: "GIFT_CODE_REVOKED",
    });
  });
});

describe("the row extends what the account holds of ITS tier, as a payment does", () => {
  const plus = (base: string, days: number) =>
    (db.prepare(`SELECT datetime(?, ?) AS d`).get(base, `+${days} days`) as { d: string }).d;

  test("the same tier: the gift starts where that tier ends", () => {
    code(CAROL_A, "VIP", "6mo");
    // One reading of the clock (see the Premium case below).
    const held = at("+10 days");
    sub("old", "carol", "VIP", "CRYPTO", held);
    committed(CAROL_A);
    const gift = one(`SELECT expires_at, access_until FROM subscriptions WHERE source = 'GIFT'`);
    // MUTATION: the base is now — the 10 days left are lost.
    expect(gift.expires_at).toBe(plus(held, 180));
    // A gift has no grace: access ends with it.
    expect(gift.access_until).toBe(gift.expires_at);
  });

  test("a higher tier never inherits a lower tier's time — it starts now", () => {
    code(CAROL_A, "VIP", "6mo");
    // Ten years of Premium stacked by payments.
    sub("ten-years", "carol", "PREMIUM", "CRYPTO", at("+3650 days"));
    committed(CAROL_A);
    // MUTATION: the base read from every tier makes
    // the VIP code run 10 years and 180 days.
    expect(one(`SELECT expires_at FROM subscriptions WHERE source = 'GIFT'`).expires_at).toBe(
      at("+180 days"),
    );
    // The Premium time runs on beneath it, untouched.
    expect(
      one(`SELECT expires_at FROM subscriptions WHERE subscription_id = 'ten-years'`).expires_at,
    ).toBe(at("+3650 days"));
  });

  test("a Premium gift extends the Premium time the account holds", () => {
    code(CAROL_B, "PREMIUM", "1mo");
    // One reading of the clock: a second ticking between the row and the
    // expectation would move the expected end by it.
    const held = at("+50 days");
    sub("prem", "carol", "PREMIUM", "GIFT", held);
    committed(CAROL_B);
    expect(
      one(
        `SELECT MAX(expires_at) AS e FROM subscriptions WHERE source = 'GIFT' AND tier = 'PREMIUM'`,
      ).e,
    ).toBe(plus(held, 30));
  });

  test("a CRYPTO line inside its renewal grace is still granting, its expiry behind now: from now", () => {
    code(CAROL_A, "VIP", "6mo");
    sub("lapsed", "carol", "VIP", "CRYPTO", at("-3 days"));
    committed(CAROL_A);
    expect(one(`SELECT expires_at FROM subscriptions WHERE source = 'GIFT'`).expires_at).toBe(
      at("+180 days"),
    );
  });

  test("a line that ended is not the base", () => {
    code(CAROL_A, "VIP", "6mo");
    sub("ended", "carol", "VIP", "TRIAL", at("-1 day"));
    sub("ended-admin", "carol", "VIP", "ADMIN", at("+400 days"));
    db.exec(
      `UPDATE subscriptions SET expires_at = datetime('now', '-2 days'), access_until = datetime('now', '-2 days')
       WHERE subscription_id = 'ended-admin'`,
    );
    committed(CAROL_A);
    expect(one(`SELECT expires_at FROM subscriptions WHERE source = 'GIFT'`).expires_at).toBe(
      at("+180 days"),
    );
  });

  test("a store line of the same tier is never the base: its time is the store's", () => {
    code(CAROL_A, "VIP", "6mo");
    sub("apple", "carol", "VIP", "APPLE", at("+300 days"));
    committed(CAROL_A);
    expect(one(`SELECT expires_at FROM subscriptions WHERE source = 'GIFT'`).expires_at).toBe(
      at("+180 days"),
    );
  });

  test("an account's other subscriptions and codes are untouched", () => {
    code(CAROL_A, "VIP", "6mo");
    sub("dave-row", "dave", "VIP", "CRYPTO", at("+10 days"));
    committed(CAROL_A);
    expect(one(`SELECT COUNT(*) AS n FROM subscriptions WHERE user_id = 'dave'`)).toEqual({ n: 1 });
    expect(one(`SELECT expires_at FROM subscriptions WHERE source = 'GIFT'`).expires_at).toBe(
      at("+180 days"),
    );
  });
});

describe("the subscription table accepts the new source", () => {
  test("GIFT is a source; an unknown one still is not", () => {
    sub("g", "u", "VIP", "GIFT", null);
    expect(() => sub("x", "u", "VIP", "COUPON", null)).toThrow(/constraint failed/);
  });
});
