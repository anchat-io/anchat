/**
 * A store line's commit, EXECUTED (serverless/oramahost/storeline.go).
 *
 * The exact statements StoreLineOps builds — written to
 * tests/vectors/store-line-ops.json by storeline_test.go, which fails when the
 * code stops producing them — run against a real SQLite with
 * db/schema.server.sql. What each case holds is the rule:
 *
 *  - a new line, its `subscription.updated` event on the owner's account topic,
 *    the tier announcement and the consumed reference land in one commit, and
 *    the event carries no store id;
 *  - the newest authority answer wins: an older one finishing late writes
 *    nothing and sends nothing;
 *  - a line is written only for the account that holds it;
 *  - a renewal sends the line but no tier announcement; a refund ends access at
 *    once, announces, and marks the end as announced;
 *  - a Google plan change ends the line it replaces, both events in one commit.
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
    JSON.parse(readFileSync(join(ROOT, "tests", "vectors", "store-line-ops.json"), "utf8")) as {
      name: string;
      ops: Op[];
    }[]
  ).map(v => [v.name, v.ops]),
);
const v = (name: string): Op[] => {
  const ops = VECTORS[name];
  if (!ops) throw new Error(`no vector ${name}`);
  return ops;
};

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  db.prepare(
    `INSERT INTO store_purchase_intents (ref, user_id, store, product_id, created_at, expires_at)
     VALUES ('6f9619ff-8b86-d011-b42d-00c04fc964ff', 'carol', 'apple', 'com.example.anchat.dev.vip.1m', 1, 2)`,
  ).run();
});
afterEach(() => db.close());

type Row = Record<string, unknown>;
const all = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...(args as never[])) as Row[];
const one = (sql: string, ...args: unknown[]) => all(sql, ...args)[0];

function run(ops: Op[]): Row[][] {
  const reads: Row[][] = [];
  db.exec("BEGIN");
  try {
    for (const op of ops) {
      const st = db.prepare(op.sql);
      const args = (op.args ?? []) as never[];
      if (op.kind === "query") reads.push(st.all(...args) as Row[]);
      else st.run(...args);
    }
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  db.exec("COMMIT");
  return reads;
}
const events = (type: string) =>
  all(`SELECT topic, data FROM events WHERE type = ? ORDER BY topic, seq`, type).map(r => ({
    topic: r.topic,
    data: JSON.parse(String(r.data)) as Row,
  }));
const line = (store = "2000000111") => one(`SELECT * FROM subscriptions WHERE store_id = ?`, store);

describe("a new line: one commit", () => {
  test("the line, its event, the announcement and the consumed reference", () => {
    const reads = run(v("carol buys VIP (apple), answer 1"));
    const l = line();
    expect(l).toMatchObject({
      user_id: "carol",
      tier: "VIP",
      source: "APPLE",
      state: "ACTIVE",
      auto_renew: 1,
      access_until: "2098-01-01 00:00:00",
      store_product_id: "com.example.anchat.dev.vip.1m",
      store_environment: "Sandbox",
      last_verified_at: 1800000000000,
      end_announced_at: null,
    });
    // The read-back: the answer the line now holds.
    expect(reads[reads.length - 1]).toEqual([{ last_verified_at: 1800000000000 }]);
    const updated = events("subscription.updated");
    expect(updated).toHaveLength(1);
    expect(updated[0].topic).toBe("user/carol/account");
    // MUTATION: the store's id, the reference or the bookkeeping in an event
    // every device keeps for 7 days.
    const text = JSON.stringify(updated[0].data);
    for (const leak of ["2000000111", "6f9619ff", "last_verified", "store_id", "notified_state"]) {
      expect(text).not.toContain(leak);
    }
    expect(updated[0].data).toMatchObject({
      subscription_id: l.subscription_id,
      tier: "VIP",
      source: "APPLE",
      access_until: "2098-01-01 00:00:00",
      state: "ACTIVE",
      auto_renew: 1,
      store_period: "1mo",
    });
    expect(events("user.tier_changed").map(e => e.topic)).toEqual(["user/carol/feed"]);
    const ref = one(`SELECT consumed_store_hash FROM store_purchase_intents`);
    expect(ref.consumed_store_hash).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe("the newest answer wins", () => {
  test("a renewal: the line moves, no tier announcement", () => {
    run(v("carol buys VIP (apple), answer 1"));
    run(v("renewed, answer 2"));
    expect(line()).toMatchObject({
      access_until: "2099-01-01 00:00:00",
      last_verified_at: 1800000060000,
    });
    expect(events("subscription.updated")).toHaveLength(2);
    expect(events("user.tier_changed")).toHaveLength(1);
  });

  test("an older answer finishing late writes nothing and sends nothing", () => {
    run(v("carol buys VIP (apple), answer 1"));
    run(v("renewed, answer 2"));
    const reads = run(v("an older answer finishing late"));
    // MUTATION: the guard dropped — a canceled state from before the renewal wins.
    expect(line()).toMatchObject({ state: "ACTIVE", access_until: "2099-01-01 00:00:00" });
    expect(events("subscription.updated")).toHaveLength(2);
    expect(reads[reads.length - 1]).toEqual([{ last_verified_at: 1800000060000 }]);
  });

  test("a refund ends access at once, is announced, and its end is marked announced", () => {
    run(v("carol buys VIP (apple), answer 1"));
    run(v("renewed, answer 2"));
    run(v("refunded, answer 3"));
    const l = line();
    expect(l).toMatchObject({
      state: "REVOKED",
      revoke_reason: "REFUND",
      access_until: "2020-01-01 00:00:00",
    });
    expect(l.end_announced_at).not.toBeNull();
    expect(events("user.tier_changed")).toHaveLength(2);
    expect(events("subscription.updated").at(-1)?.data).toMatchObject({
      state: "REVOKED",
      revoked_at: "2020-01-01 00:00:00",
    });
  });
});

describe("a line is its account's", () => {
  test("another account writing the line changes nothing and owes nothing", () => {
    run(v("carol buys VIP (apple), answer 1"));
    const reads = run(v("dave writes carol's line"));
    expect(line()).toMatchObject({ user_id: "carol", last_verified_at: 1800000000000 });
    expect(all(`SELECT 1 FROM events WHERE topic LIKE 'user/dave/%'`)).toEqual([]);
    expect(reads[reads.length - 1]).toEqual([{ last_verified_at: 1800000000000 }]);
  });

  test("one store subscription is one line: the database refuses a second binding", () => {
    run(v("carol buys VIP (apple), answer 1"));
    expect(() =>
      db
        .prepare(
          `INSERT INTO subscriptions (subscription_id, user_id, tier, source, starts_at, store_id, auto_renew, created_at, updated_at)
           VALUES ('other-id', 'dave', 'VIP', 'APPLE', 't', '2000000111', 1, 't', 't')`,
        )
        .run(),
    ).toThrow(/UNIQUE constraint failed/);
    // A store line without its store id, and a store id on any other line.
    expect(() =>
      db
        .prepare(
          `INSERT INTO subscriptions (subscription_id, user_id, tier, source, starts_at, created_at, updated_at)
           VALUES ('x', 'dave', 'VIP', 'GOOGLE', 't', 't', 't')`,
        )
        .run(),
    ).toThrow(/CHECK constraint failed/);
    expect(() =>
      db
        .prepare(
          `INSERT INTO subscriptions (subscription_id, user_id, tier, source, starts_at, store_id, created_at, updated_at)
           VALUES ('y', 'dave', 'VIP', 'CRYPTO', 't', 'z', 't', 't')`,
        )
        .run(),
    ).toThrow(/CHECK constraint failed/);
  });
});

describe("a Google plan change", () => {
  test("ends the line it replaces, both events in one commit", () => {
    run(v("carol buys Premium (google)"));
    run(v("carol upgrades on google"));
    const old = line("old-token-123456");
    const neu = line("new-token-654321");
    // MUTATION: the old line left granting beside the new one.
    expect(old).toMatchObject({
      state: "EXPIRED",
      auto_renew: 0,
      access_until: "2027-01-15 08:01:00",
    });
    expect(old.end_announced_at).not.toBeNull();
    expect(neu).toMatchObject({
      tier: "VIP",
      linked_store_id: "old-token-123456",
      state: "ACTIVE",
    });
    const updated = events("subscription.updated");
    expect(updated).toHaveLength(3);
    expect(
      updated
        .slice(1)
        .map(e => e.data.tier)
        .sort(),
    ).toEqual(["PREMIUM", "VIP"]);
  });
});
