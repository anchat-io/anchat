/**
 * The development build's TEST TIER: the tier switch
 * (serverless/subscription-tier-switch, devnet `example-ns` only) sets the tier
 * the account has, whatever its entitlement lines and NFT say. It used to write
 * an ADMIN line, and the tier is the max of the lines: after an App Store sandbox
 * VIP purchase, a switch to Free or Premium changed nothing.
 *
 * Held here:
 *   - the server's tier reads (oramahost/tieroverride.go, rpc.go), EXECUTED from
 *     the vectors the Go test pins (tests/vectors/tier-override-reads.json) on a
 *     real SQLite with db/schema.server.sql: a test tier lowers below a store
 *     line, a cleared or ended one gives the lines back, and with none the
 *     answer is the line's, as before the table existed;
 *   - the device's: the live `subscription.test_tier` and the snapshot through
 *     the one writer, seq-ordered, and every tier read deciding by it;
 *   - that a test tier that ends by time is announced once per end (the
 *     `ended` vector, subscription-expiry-reminders' pass);
 *   - that no function but a development-only one writes a test tier (the reminders'
 *     announcement mark apart), and no device code but its one writer.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { subscriptionLine } from "../helpers/subscriptionLine";
import {
  applySubscriptionTestTier,
  registerAccountApplyHandlers,
} from "@/infrastructure/sync/applyHandlers/account";
import { upsertSubscriptionRow } from "@/data/repositories/subscriptionRows";
import { tierOverrideOf, upsertTierOverride } from "@/data/repositories/tierOverrideRows";
import { tierWithin } from "@/features/subscription/tierWithin";
import { getUserTier } from "@/features/subscription/tier";
import { localWalletTier } from "@/core/use-cases/wallets/contactWallets";

const ROOT = join(__dirname, "..", "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

function filesUnder(dir: string, re: RegExp): string[] {
  const out: string[] = [];
  const walk = (abs: string) => {
    for (const name of readdirSync(abs)) {
      if (name === "node_modules" || name.startsWith(".")) continue;
      const p = join(abs, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (re.test(name)) out.push(relative(ROOT, p));
    }
  };
  walk(join(ROOT, dir));
  return out;
}

// -----------------------------------------------------------------------------
// The server's reads, executed
// -----------------------------------------------------------------------------

describe("the server decides the tier by the test tier first", () => {
  const vectors = JSON.parse(read("tests/vectors/tier-override-reads.json")) as {
    deciding: string;
    tiersOf: string;
    ended: string;
  };
  let db: DatabaseSync;
  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    db.exec(serverSchemaSql());
    db.prepare(
      `INSERT INTO users (user_id, created_at, updated_at) VALUES ('me', '2026-11-01', '2026-11-01')`,
    ).run();
    // An App Store sandbox VIP line, granting for a month.
    db.prepare(
      `INSERT INTO subscriptions (subscription_id, user_id, tier, source, starts_at, expires_at,
         access_until, auto_renew, state, store_id, created_at, updated_at)
       VALUES ('sub_apple_x', 'me', 'VIP', 'APPLE', datetime('now'), datetime('now', '+30 days'),
         datetime('now', '+30 days'), 1, 'ACTIVE', 'otx-1', datetime('now'), datetime('now'))`,
    ).run();
  });
  afterEach(() => db.close());

  const setTest = (tier: string | null, until: string | null) =>
    db
      .prepare(
        `INSERT INTO tier_overrides (user_id, tier, until, updated_at, server_seq) VALUES ('me', ?, ?, 'now', 1)
         ON CONFLICT(user_id) DO UPDATE SET tier = excluded.tier, until = excluded.until`,
      )
      .run(tier, until);
  const deciding = () => db.prepare(vectors.deciding).all("me", "me");
  const tiersOf = () =>
    db.prepare(vectors.tiersOf).all(JSON.stringify(["me"])) as Array<{
      sub_tier: string;
      override_tier: string;
    }>;

  it("with no test tier, answers the line, as before the table existed", () => {
    expect(deciding()).toEqual([{ tier: "VIP", override: 0 }]);
    expect(tiersOf()[0]).toMatchObject({ sub_tier: "VIP", override_tier: "" });
  });

  it("a FREE or PREMIUM test tier decides below a VIP store line, which is untouched", () => {
    setTest("FREE", null);
    // MUTATION: the test tier ordered as a line (by tier rank) — the VIP line decides.
    expect(deciding()).toEqual([{ tier: "FREE", override: 1 }]);
    expect(tiersOf()[0]).toMatchObject({ sub_tier: "VIP", override_tier: "FREE" });
    setTest("PREMIUM", "2099-01-01 00:00:00");
    expect(deciding()).toEqual([{ tier: "PREMIUM", override: 1 }]);
    expect(
      db
        .prepare(`SELECT tier, source, access_until > datetime('now') AS g FROM subscriptions`)
        .all(),
    ).toEqual([{ tier: "VIP", source: "APPLE", g: 1 }]);
  });

  it("a cleared test tier, or one past its end, gives the lines back", () => {
    setTest(null, null);
    // MUTATION: the holds predicate without `tier IS NOT NULL` — a cleared row decides (no tier).
    expect(deciding()).toEqual([{ tier: "VIP", override: 0 }]);
    expect(tiersOf()[0]).toMatchObject({ override_tier: "" });
    setTest("PREMIUM", "2000-01-01 00:00:00");
    // MUTATION: the end not compared — a 7-day test tier holds for ever.
    expect(deciding()).toEqual([{ tier: "VIP", override: 0 }]);
  });

  it("a test tier that ended by time is announced once per end, and a new end afresh", () => {
    const ended = () => db.prepare(vectors.ended).all();
    const announce = () =>
      db.prepare(`UPDATE tier_overrides SET ended_announced_until = until`).run();
    setTest("PREMIUM", "2099-01-01 00:00:00");
    // MUTATION: the end not compared — a test tier that holds announced as ended.
    expect(ended()).toEqual([]);
    setTest("PREMIUM", "2000-01-01 00:00:00");
    expect(ended()).toEqual([{ user_id: "me" }]);
    announce();
    // MUTATION: the mark not read — announced every day.
    expect(ended()).toEqual([]);
    // A later switch, ended too: a new until, announced afresh.
    setTest("VIP", "2001-01-01 00:00:00");
    // MUTATION: the mark as a boolean — a later end never announced.
    expect(ended()).toEqual([{ user_id: "me" }]);
    // A FREE or cleared test tier has no end: its switch announced it.
    setTest("FREE", null);
    expect(ended()).toEqual([]);
    setTest(null, null);
    expect(ended()).toEqual([]);
  });

  it("refuses a row whose end does not match its tier", () => {
    expect(() => setTest("VIP", null)).toThrow(/CHECK/);
    expect(() => setTest("FREE", "2099-01-01 00:00:00")).toThrow(/CHECK/);
    expect(() => setTest(null, "2099-01-01 00:00:00")).toThrow(/CHECK/);
  });
});

// -----------------------------------------------------------------------------
// The device
// -----------------------------------------------------------------------------

describe("the device decides the tier by the test tier first", () => {
  let f: LocalDbFixture;
  beforeEach(async () => {
    f = await makeLocalDb();
    f.raw
      .prepare(
        `INSERT INTO users (user_id, username, created_at, updated_at) VALUES ('me', 'me', 'x', 'x')`,
      )
      .run();
    await f.db.runInTransaction(tx =>
      upsertSubscriptionRow(tx, {
        ...subscriptionLine({
          subscription_id: "sub_apple_x",
          tier: "VIP",
          source: "APPLE",
          store_product_id: "com.example.anchat.dev.vip.1m",
          expires_at: "2099-01-01 00:00:00",
          access_until: "2099-01-01 00:00:00",
          auto_renew: 1,
        }),
        server_seq: 3,
      }),
    );
  });
  afterEach(async () => {
    await f.close();
  });

  const event = (seq: number) =>
    ({
      topic: "user/me/account",
      seq,
      type: "subscription.test_tier",
      server_timestamp: 0,
    }) as never;
  const testTier = (seq: number, tier: string | null, until: string | null = null) =>
    f.db.runInTransaction(tx =>
      applySubscriptionTestTier({} as never)(
        { user_id: "me", tier, until, updated_at: "2026-11-23T10:00:00.000Z", server_seq: seq },
        tx,
        event(seq),
      ),
    );
  const tier = () => f.db.runInTransaction(tx => tierWithin(tx, "me"));
  const walletTier = () => f.db.runInTransaction(tx => localWalletTier("me").tier(tx));

  it("a FREE test tier is FREE beside a VIP store line; clearing gives VIP back", async () => {
    expect(await tier()).toBe("VIP");
    await testTier(5, "FREE");
    // MUTATION: the test tier read as one more line in the max — VIP.
    expect(await tier()).toBe("FREE");
    expect(await walletTier()).toBe("FREE");
    await testTier(6, "PREMIUM", "2099-01-01 00:00:00");
    expect(await tier()).toBe("PREMIUM");
    await testTier(7, null);
    // MUTATION: the cleared row read as a tier — the account stays at its test tier.
    expect(await tier()).toBe("VIP");
    expect(await walletTier()).toBe("VIP");
    // The store line was never touched.
    expect(f.raw.prepare(`SELECT tier, source, server_seq FROM subscriptions`).all()).toEqual([
      { tier: "VIP", source: "APPLE", server_seq: 3 },
    ]);
  });

  it("a test tier past its end decides nothing", async () => {
    await testTier(5, "PREMIUM", "2000-01-01 00:00:00");
    // MUTATION: `until` not compared — a 7-day test tier holds for ever on the device.
    expect(await tier()).toBe("VIP");
  });

  it("an older delivery (a snapshot read before a later switch) never puts the earlier tier back", async () => {
    await testTier(7, null);
    // MUTATION: the upsert without its seq compare — the snapshot's FREE comes back.
    await f.db.runInTransaction(tx =>
      upsertTierOverride(
        tx,
        tierOverrideOf(
          { user_id: "me", tier: "FREE", until: null, updated_at: "x" },
          "sync.backfill tier_overrides",
          5,
        ),
      ),
    );
    expect(await tier()).toBe("VIP");
  });

  it("refuses a row it cannot read", () => {
    const ok = { user_id: "me", tier: "VIP", until: "2099-01-01 00:00:00", updated_at: "x" };
    const refusals: [Record<string, unknown>, unknown, RegExp][] = [
      [{ ...ok, tier: "GOLD" }, 5, /GOLD is not known/],
      [{ ...ok, until: null }, 5, /with until null/],
      [{ ...ok, tier: "FREE" }, 5, /test tier FREE with until/],
      [{ ...ok, user_id: "" }, 5, /without user_id/],
      [{ user_id: "me", until: null, updated_at: "x" }, 5, /without tier/],
      [ok, null, /without its server_seq/],
    ];
    for (const [row, seq, why] of refusals) {
      // MUTATION: a field read without its check.
      expect(() => tierOverrideOf(row, "subscription.test_tier", seq)).toThrow(why);
    }
  });

  it("is registered on the account topic", () => {
    const registered: string[] = [];
    registerAccountApplyHandlers(
      { registerHandler: (type: string) => void registered.push(type) } as never,
      {} as never,
    );
    expect(registered).toContain("subscription.test_tier");
  });

  it("every tier read passes the test tier, and the NFT never wins over it", () => {
    const vipNft = {
      preferences: JSON.stringify({ nft_collection_type: "100", nft_verified_at: Date.now() }),
    };
    expect(getUserTier(vipNft, null, "FREE")).toBe("FREE");
    expect(getUserTier(vipNft, null, null)).toBe("VIP");
    // MUTATION: a reader of the tier that does not ask the test tier — it decides by the lines.
    for (const path of [
      "src/features/subscription/tierWithin.ts",
      "src/features/subscription/services/SubscriptionService.ts",
      "src/core/use-cases/wallets/contactWallets.ts",
    ]) {
      expect([path, /TIER_OVERRIDE_SQL|testTierOf\(/.test(read(path))]).toEqual([path, true]);
    }
  });
});

// -----------------------------------------------------------------------------
// Who writes a test tier
// -----------------------------------------------------------------------------

describe("a test tier is written by a development-only function alone", () => {
  const WRITE = /\b(INSERT(\s+OR\s+\w+)?\s+INTO|UPDATE|REPLACE\s+INTO)\s+tier_overrides\b/i;
  const developmentOnly = Object.keys(
    (JSON.parse(read("serverless/development-only.json")) as { functions: Record<string, string> })
      .functions,
  );

  it("on the server: only the development-only tier switch writes it; only a vanish deletes it", () => {
    const sources = filesUnder("serverless", /\.go$/).filter(p => !p.endsWith("_test.go"));
    expect(sources.length).toBeGreaterThan(200);
    const writers = sources.filter(p => WRITE.test(read(p)));
    // MUTATION: a second writer (a production function, or a shared helper every
    // function links) — a test tier could exist where the switch never does.
    expect(writers).toEqual([
      "serverless/subscription-expiry-reminders/function.go",
      "serverless/subscription-tier-switch/function.go",
    ]);
    for (const w of writers.filter(p => !p.includes("subscription-expiry-reminders")))
      expect(developmentOnly).toContain(w.split("/")[1]);
    // The reminders write the end's announcement mark and nothing else: no
    // insert, and no column of the tier.
    const reminders = read("serverless/subscription-expiry-reminders/function.go");
    const statements =
      reminders.match(/(INSERT[^`]*INTO|UPDATE|REPLACE\s+INTO)\s+tier_overrides[^`]*/gi) ?? [];
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(
      /^UPDATE tier_overrides SET ended_announced_until = until\s+WHERE /,
    );
    expect(sources.filter(p => /DELETE\s+FROM\s+tier_overrides\b/i.test(read(p)))).toEqual([
      "serverless/account-vanish/function.go",
    ]);
  });

  it("on the device: the one writer", () => {
    const writers = filesUnder("src", /\.(ts|tsx)$/).filter(p => WRITE.test(read(p)));
    expect(writers).toEqual(["src/data/repositories/tierOverrideRows.ts"]);
  });

  it("the switch writes, ends and stacks on no entitlement line", () => {
    const fn = read("serverless/subscription-tier-switch/function.go");
    // MUTATION: the old ADMIN line or the end of the account's lines restored.
    expect(fn).not.toMatch(/subscriptions/);
  });
});
