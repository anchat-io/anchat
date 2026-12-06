/**
 * The account's blind tokens of both purposes on this
 * device (`LocalTokenWallet`, C5; consumed by C3's first contact and by the
 * private directory).
 *
 * Real SQLite with the local migrations (0208), the real crypto core and the
 * real at-rest sealing (`sealTokenSecret` under a test wrap key), and an
 * in-process `intro.issue` that behaves as the server function does: the day's
 * remainder of the tier's budget in one batch, `INTRO_COUNT_MISMATCH` (`count` /
 * `issued_today`), `INTRO_EPOCH_MISMATCH`, and the same answer to the same
 * request (a client write keyed by its digest). Its evaluations are RFC 9497
 * POPRF under the purpose's root, DeriveKeyPair(seed, "anchat-<purpose>-root-v1"),
 * with the month as the info, and its answers name the root by key id
 * (`helpers/poprfServer.ts`).
 */
import * as core from "@/data/crypto/core";
import { fromBase64, toBase64, toHex } from "@/data/crypto/utils/encoding";
import {
  currentIntroKeyEpoch,
  tokenInfo,
  tokenInput,
  tokenKeyId,
  type TokenPurpose,
} from "@/data/crypto/v2/introToken";
import { openTokenSecret, sealTokenSecret } from "@/data/crypto/v2/secretStore";
import type { Tier } from "@/features/subscription/types";
import { logger } from "@/infrastructure/logger";
import {
  LocalTokenWallet,
  TOKEN_DAILY_BUDGET,
  TokensExhaustedError,
  type TokenSealer,
} from "@/infrastructure/tokens/TokenWallet";

import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { blindEvaluateBatch, deriveRootKey, evaluate } from "../helpers/poprfServer";

const SEED_HEX = "07".repeat(32);

jest.mock("@deployment/introKeys", () => {
  const lib = require("../../scripts/token-keys-lib.cjs");
  return {
    "devnet/test-ns": lib.deriveRoots(
      "intro",
      Uint8Array.from(Buffer.from("07".repeat(32), "hex")),
    ),
  };
});

const SEED = Uint8Array.from(Buffer.from(SEED_HEX, "hex"));
/**
 * The root a purpose is issued under: a verify batch under the lookup root, as intro-issue
 * does (stated here, not read from introToken's map, so a wrong map cannot agree with itself).
 */
const rootOf = (purpose: TokenPurpose) =>
  deriveRootKey(
    SEED,
    new TextEncoder().encode(`anchat-${purpose === "verify" ? "lookup" : purpose}-root-v1`),
  );
/**
 * Per device (intro, lookup and verify): each device its own
 * figure, the account capped at 5 × it. Link alone is the account's shared day.
 */
const PER_DEVICE: ReadonlySet<TokenPurpose> = new Set(["intro", "lookup", "verify"]);
const MAX_DEVICES = 5;
const DAY = 86_400_000;
const NOV_9 = Date.UTC(2026, 10, 9, 10, 0, 0);
const ME = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";

const refusal = (
  code: string,
  reason: string,
  retryable: boolean,
  details: Record<string, unknown> = {},
) =>
  Object.assign(new Error(`${code}: ${reason}`), {
    code,
    retryable,
    details: { reason, ...details },
  });

/**
 * `intro.issue` for one account, as the function decides it: of an intro,
 * lookup or verify day each device is issued its own figure, the account capped
 * at 5 × it over every device's issuance of the day; of
 * a link day each of the account's `devices` active devices a SHARE,
 * ceil(budget / devices), the account's total capped at the budget. Keyed per
 * device; `expected` is what is left of the calling device's figure, and a spent
 * day names which bound is spent (`spent`: "device" or "account").
 */
function server(clock: { now: number }, tier: Tier) {
  const issued = new Map<string, number>();
  const byDevice = new Map<string, number>();
  const answers = new Map<string, unknown>();
  const calls: string[] = [];
  const s = {
    calls,
    tier,
    devices: 1,
    loseNextAnswer: false,
    wrongKey: false,
    /** A server from before `spent`: its `issued_today` names no bound. */
    namesSpent: true,
    /** The server's month when it is not the clock's (a server across a month's turn). */
    month: null as number | null,
    issuedOn: (purpose: TokenPurpose) =>
      issued.get(`${purpose}:${Math.floor(clock.now / DAY)}`) ?? 0,
    issuedTo: (device: string, purpose: TokenPurpose) =>
      byDevice.get(`${device}:${purpose}:${Math.floor(clock.now / DAY)}`) ?? 0,
    issue: async (
      req: { purpose: TokenPurpose; key_epoch: number; blinded: string[] },
      device = "d1",
    ) => {
      const text = JSON.stringify(req);
      calls.push(text);
      if (answers.has(`${device}|${text}`)) return answers.get(`${device}|${text}`);
      const month = s.month ?? currentIntroKeyEpoch(clock.now);
      if (req.key_epoch !== month)
        throw refusal("INTRO_EPOCH_MISMATCH", "key_epoch", false, { current: month });
      const dayKey = `${req.purpose}:${Math.floor(clock.now / DAY)}`;
      const deviceKey = `${device}:${dayKey}`;
      const budget = TOKEN_DAILY_BUDGET[req.purpose][s.tier];
      const perDevice = PER_DEVICE.has(req.purpose);
      const share = perDevice ? budget : Math.ceil(budget / s.devices);
      const accountCap = perDevice ? budget * MAX_DEVICES : budget;
      const deviceLeft = share - (byDevice.get(deviceKey) ?? 0);
      const accountLeft = accountCap - (issued.get(dayKey) ?? 0);
      const expected = Math.min(deviceLeft, accountLeft);
      if (expected <= 0) {
        const toMidnight = Math.ceil(((Math.floor(clock.now / DAY) + 1) * DAY - clock.now) / 1000);
        throw refusal("INTRO_COUNT_MISMATCH", "issued_today", true, {
          expected: 0,
          retry_after: toMidnight,
          ...(s.namesSpent
            ? { spent: accountLeft <= 0 || accountLeft < deviceLeft ? "account" : "device" }
            : {}),
        });
      }
      if (req.blinded.length !== expected)
        throw refusal("INTRO_COUNT_MISMATCH", "count", false, { expected });
      const root = rootOf(req.purpose === "intro" && s.wrongKey ? "lookup" : req.purpose);
      const out = blindEvaluateBatch(
        root,
        req.blinded.map(fromBase64),
        tokenInfo(req.purpose, month),
      );
      const answer = {
        key_epoch: month,
        // A wrong key still names the pinned root: the proof is what refuses it.
        key_id: tokenKeyId(rootOf(req.purpose).pk),
        evaluated: out.evaluated.map(toBase64),
        proof: toBase64(out.proof),
      };
      issued.set(dayKey, (issued.get(dayKey) ?? 0) + req.blinded.length);
      byDevice.set(deviceKey, (byDevice.get(deviceKey) ?? 0) + req.blinded.length);
      answers.set(`${device}|${text}`, answer);
      if (s.loseNextAnswer) {
        s.loseNextAnswer = false;
        throw Object.assign(new Error("TIMEOUT"), { code: "TIMEOUT", retryable: true });
      }
      return answer;
    },
  };
  return s;
}

const WRAP = new Uint8Array(32).fill(0x5a);
const sealer: TokenSealer = {
  seal: async b => sealTokenSecret(b, WRAP),
  open: async (sealed, n) => openTokenSecret(sealed, WRAP, n),
};

let db: TestDb;
beforeAll(() => core.rngHealthCheck());
beforeEach(() => {
  db = makeTestDb();
});
afterEach(() => db.close());

function rig(tier: Tier = "FREE", knownTier: Tier | null = tier) {
  const clock = { now: NOV_9 };
  const srv = server(clock, tier);
  const make = () =>
    new LocalTokenWallet({
      userId: ME,
      namespace: "devnet/test-ns",
      issue: srv.issue,
      tier: async () => knownTier,
      sealer,
      db,
      now: () => clock.now,
    });
  return { clock, srv, wallet: make(), make };
}

const rows = (purpose?: TokenPurpose) =>
  db.raw
    .prepare(`SELECT * FROM token_wallet WHERE user_id = ?${purpose ? " AND purpose = ?" : ""}`)
    .all(...(purpose ? [ME, purpose] : [ME])) as Array<Record<string, unknown>>;

/** The server's own check of a redeemed token: y is Evaluate(root, x, info(e)). */
const redeemable = (t: {
  purpose: TokenPurpose;
  keyEpoch: number;
  nonce: Uint8Array;
  output: Uint8Array;
}) =>
  toHex(
    evaluate(
      rootOf(t.purpose),
      tokenInput(t.purpose, t.keyEpoch, t.nonce),
      tokenInfo(t.purpose, t.keyEpoch),
    ),
  ) === toHex(t.output);

describe("issuance", () => {
  it("issues each purpose's whole day for the tier, under its own key, and each token redeems", async () => {
    // MUTATION: issue under the other purpose's key or label and no token redeems.
    const { wallet, srv } = rig("FREE");
    expect(await wallet.refill("intro")).toEqual({ kind: "issued", count: 20 });
    expect(await wallet.refill("lookup")).toEqual({ kind: "issued", count: 25 });
    expect(JSON.parse(srv.calls[0])).toMatchObject({ purpose: "intro", key_epoch: 202611 });
    expect(JSON.parse(srv.calls[1]).purpose).toBe("lookup");
    const intro = await wallet.take("intro");
    const lookup = await wallet.take("lookup");
    expect(intro.purpose).toBe("intro");
    expect(lookup.purpose).toBe("lookup");
    expect(redeemable(intro)).toBe(true);
    expect(redeemable(lookup)).toBe(true);
    expect(TOKEN_DAILY_BUDGET.intro).toEqual({ FREE: 20, PREMIUM: 60, VIP: 60 });
    expect(TOKEN_DAILY_BUDGET.lookup).toEqual({ FREE: 25, PREMIUM: 25, VIP: 25 });
    expect(TOKEN_DAILY_BUDGET.verify).toEqual({ FREE: 30, PREMIUM: 30, VIP: 30 });
  });

  it("a stale tier is corrected by the server's own count, once", async () => {
    const { wallet, srv } = rig("FREE", "VIP");
    expect(await wallet.refill("intro")).toEqual({ kind: "issued", count: 20 });
    expect(srv.calls.map(c => JSON.parse(c).blinded.length)).toEqual([60, 20]);
  });

  it("a lost answer is recovered by sending the SAME request: the day is not lost or doubled", async () => {
    // MUTATION: draw a new batch on the retry (or not write the request down first) and the
    // server's answer to the first is lost with the day's budget.
    const { srv, make } = rig("PREMIUM");
    srv.loseNextAnswer = true;
    await expect(make().refill("lookup")).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(db.raw.prepare(`SELECT COUNT(*) AS n FROM token_issue_pending`).get()).toEqual({ n: 1 });
    // A restart in between: the request is on disk, not in memory.
    expect(await make().refill("lookup")).toEqual({ kind: "issued", count: 25 });
    expect(srv.calls[1]).toBe(srv.calls[0]);
    expect(srv.issuedOn("lookup")).toBe(25);
    expect(db.raw.prepare(`SELECT COUNT(*) AS n FROM token_issue_pending`).get()).toEqual({ n: 0 });
  });

  it("a share already spent is remembered until its retry_after: nothing is asked before it", async () => {
    const { wallet, srv } = rig("FREE");
    await wallet.refill("intro");
    // The device lost its record of today's issuance (a restore): the server's word decides.
    db.raw.prepare(`DELETE FROM token_wallet_state`).run();
    const next = (Math.floor(NOV_9 / DAY) + 1) * DAY;
    expect(await wallet.refill("intro")).toEqual({
      kind: "spent-today",
      nextIssueAtMs: next,
      spent: "device",
    });
    const calls = srv.calls.length;
    expect(await wallet.refill("intro")).toEqual({
      kind: "spent-today",
      nextIssueAtMs: next,
      spent: "device",
    });
    expect(srv.calls.length).toBe(calls);
  });

  it("an answer proved under another key is INTRO_PROOF_INVALID: no token, and the request is dropped", async () => {
    // MUTATION: keep the pending request and every refill resends a request whose answer
    // will never verify; accept the batch and tokens no intro door redeems exist.
    const { wallet, srv } = rig("FREE");
    srv.wrongKey = true;
    await expect(wallet.refill("intro")).rejects.toMatchObject({ code: "INTRO_PROOF_INVALID" });
    expect(rows()).toEqual([]);
    expect(db.raw.prepare(`SELECT COUNT(*) AS n FROM token_issue_pending`).get()).toEqual({ n: 0 });
  });

  it("a server across a month's turn is taken at its word once, for a month next to the device's", async () => {
    // MUTATION: drop the plausibility check and a server puts one device on a month
    // nobody else uses, recognising its tokens at redemption.
    const { wallet, srv } = rig("FREE");
    srv.month = 202612; // the device's clock still says November 9
    expect(await wallet.refill("intro")).toEqual({ kind: "issued", count: 20 });
    expect(srv.calls.map(c => JSON.parse(c).key_epoch)).toEqual([202611, 202612]);
    expect(rows("intro").every(r => r.key_epoch === 202612)).toBe(true);

    const far = rig("FREE");
    far.srv.month = 202702;
    await expect(far.wallet.refill("lookup")).rejects.toMatchObject({
      code: "INTRO_EPOCH_IMPLAUSIBLE",
    });
    expect(far.srv.calls).toHaveLength(1);
    expect(db.raw.prepare(`SELECT COUNT(*) AS n FROM token_issue_pending`).get()).toEqual({ n: 0 });
  });

  it("once a UTC day, whatever the wallet holds — never by how much was used", async () => {
    // MUTATION: refill only below a mark and the issuance pattern tells the server how much
    // the account searches.
    const { wallet, srv, clock } = rig("FREE");
    await wallet.refill("lookup");
    expect(await wallet.refill("lookup")).toEqual({ kind: "issued-today" });
    expect(srv.calls).toHaveLength(1);
    clock.now += DAY;
    expect(await wallet.refill("lookup")).toEqual({ kind: "issued", count: 25 });
    expect(await wallet.count("lookup")).toBe(50);
  });

  it("refills of one purpose run once at a time", async () => {
    const { wallet, srv } = rig("FREE");
    const [a, b] = await Promise.all([wallet.refill("intro"), wallet.refill("intro")]);
    expect(a).toEqual(b);
    expect(srv.calls).toHaveLength(1);
  });
});

describe("each device its own day, the account capped", () => {
  /** A wallet of device `device` of the same account: its own database, the shared server. */
  function deviceWallet(r: ReturnType<typeof rig>, device: string, local: TestDb) {
    return new LocalTokenWallet({
      userId: ME,
      namespace: "devnet/test-ns",
      issue: req => r.srv.issue(req, device),
      tier: async () => r.srv.tier,
      sealer,
      db: local,
      now: () => r.clock.now,
    });
  }

  it("two devices each take their whole intro and lookup day at the first ask, every day", async () => {
    // MUTATION: intro back on the shared rule and the second device asks 20, is told 10.
    const r = rig("FREE");
    r.srv.devices = 2;
    const dbB = makeTestDb();
    const a = deviceWallet(r, "dev-a", db);
    const b = deviceWallet(r, "dev-b", dbB);
    expect(await a.refill("intro")).toEqual({ kind: "issued", count: 20 });
    expect(await b.refill("intro")).toEqual({ kind: "issued", count: 20 });
    expect(await a.refill("lookup")).toEqual({ kind: "issued", count: 25 });
    expect(await b.refill("lookup")).toEqual({ kind: "issued", count: 25 });
    // No correction: each request is the device's whole day.
    expect(r.srv.calls.map(c => JSON.parse(c).blinded.length)).toEqual([20, 20, 25, 25]);
    expect(await a.count("intro")).toBe(20);
    expect(await b.count("intro")).toBe(20);
    // Each device's tokens redeem, and no token is held by both.
    const ta = await a.take("intro");
    const tb = await b.take("intro");
    expect(redeemable(ta) && redeemable(tb)).toBe(true);
    expect(ta.tokenHash).not.toBe(tb.tokenHash);
    // Same day again: neither asks; the next day each gets its day again.
    const calls = r.srv.calls.length;
    expect(await a.refill("intro")).toEqual({ kind: "issued-today" });
    expect(r.srv.calls.length).toBe(calls);
    r.clock.now += DAY;
    expect(await a.refill("intro")).toEqual({ kind: "issued", count: 20 });
    expect(await b.refill("intro")).toEqual({ kind: "issued", count: 20 });
    dbB.close();
  });

  it("a device linked after the others drew their day still takes its whole day", async () => {
    const r = rig("PREMIUM");
    r.srv.devices = 1;
    const dbB = makeTestDb();
    expect(await deviceWallet(r, "dev-a", db).refill("intro")).toEqual({
      kind: "issued",
      count: 60,
    });
    r.srv.devices = 2;
    const b = deviceWallet(r, "dev-b", dbB);
    expect(await b.refill("intro")).toEqual({ kind: "issued", count: 60 });
    expect(redeemable(await b.take("intro"))).toBe(true);
    dbB.close();
  });

  it("the account's cap counts devices removed today; past it a new device is told so by name", async () => {
    // Five devices linked and forgotten today each took their 20: the FREE cap of 100.
    const r = rig("FREE");
    const dbs = Array.from({ length: 6 }, (_, i) => (i === 0 ? db : makeTestDb()));
    for (let i = 0; i < 5; i++) {
      expect(await deviceWallet(r, `gone-${i}`, dbs[i]).refill("intro")).toEqual({
        kind: "issued",
        count: 20,
      });
    }
    const info = jest.spyOn(logger, "info");
    const next = (Math.floor(NOV_9 / DAY) + 1) * DAY;
    // MUTATION: the cap left out of the server — a link → Forget → link cycle farms tokens.
    expect(await deviceWallet(r, "linked-again", dbs[5]).refill("intro")).toEqual({
      kind: "spent-today",
      nextIssueAtMs: next,
      spent: "account",
    });
    expect(r.srv.issuedOn("intro")).toBe(100);
    // MUTATION: `spent` not read — the account's cap logged as this device's day.
    expect(info).toHaveBeenCalledWith("token_wallet.spent_today", {
      purpose: "intro",
      spent: "account",
      next_issue_at_ms: next,
    });
    info.mockRestore();
    dbs.slice(1).forEach(d => d.close());
  });

  it("the bound a day was refused on is kept with the day and carried on the exhausted error", async () => {
    const r = rig("FREE");
    const dbs = Array.from({ length: 6 }, (_, i) => (i === 0 ? db : makeTestDb()));
    const next = (Math.floor(NOV_9 / DAY) + 1) * DAY;
    // The account's cap spent by devices removed today: this device never drew a token.
    for (let i = 1; i < 6; i++) await deviceWallet(r, `gone-${i}`, dbs[i]).refill("intro");
    const mine = deviceWallet(r, "linked-again", db);
    // MUTATION: `spent` logged and dropped — the error says nothing, and the search tells
    // this device it used a day it never drew.
    await expect(mine.take("intro")).rejects.toMatchObject({
      code: "INTRO_TOKENS_EXHAUSTED",
      nextIssueAtMs: next,
      spent: "account",
    });
    expect(
      db.raw.prepare(`SELECT spent FROM token_wallet_state WHERE purpose = 'intro'`).get(),
    ).toEqual({ spent: "account" });
    // Kept across a restart, with nothing asked of the server before the day turns.
    const calls = r.srv.calls.length;
    await expect(deviceWallet(r, "linked-again", db).take("intro")).rejects.toMatchObject({
      spent: "account",
    });
    expect(r.srv.calls.length).toBe(calls);
    dbs.slice(1).forEach(d => d.close());
  });

  it("this device's own day refused is said as the device's", async () => {
    const r = rig("FREE");
    const a = deviceWallet(r, "dev-a", db);
    await a.refill("intro");
    // The device lost its record of the day (a restore) and spent what it held.
    db.raw.prepare(`DELETE FROM token_wallet_state`).run();
    db.raw.prepare(`DELETE FROM token_wallet`).run();
    await expect(a.take("intro")).rejects.toMatchObject({
      code: "INTRO_TOKENS_EXHAUSTED",
      spent: "device",
    });
  });

  it("a server that names no bound leaves it unknown, never 'device'", async () => {
    const r = rig("FREE");
    r.srv.namesSpent = false;
    const a = deviceWallet(r, "dev-a", db);
    await a.refill("intro");
    db.raw.prepare(`DELETE FROM token_wallet_state`).run();
    db.raw.prepare(`DELETE FROM token_wallet`).run();
    // MUTATION: an absent `spent` defaulted to "device" (or "account").
    expect(await a.refill("intro")).toMatchObject({ kind: "spent-today", spent: null });
    await expect(a.take("intro")).rejects.toMatchObject({
      code: "INTRO_TOKENS_EXHAUSTED",
      spent: null,
    });
  });

  it("a day issued and used up names no bound, and a new day's batch clears the last one", async () => {
    const r = rig("FREE");
    const a = deviceWallet(r, "dev-a", db);
    await a.refill("intro");
    db.raw.prepare(`DELETE FROM token_wallet`).run();
    // Nothing was refused: which bound would have held is not known.
    await expect(a.take("intro")).rejects.toMatchObject({ spent: null });
    // A refused day, then the next day's batch: the old bound does not outlive its day.
    db.raw.prepare(`DELETE FROM token_wallet_state`).run();
    expect(await a.refill("intro")).toMatchObject({ spent: "device" });
    r.clock.now += DAY;
    expect(await a.refill("intro")).toEqual({ kind: "issued", count: 20 });
    // MUTATION: the issued batch's state write keeps `spent` — tomorrow's exhaustion says
    // yesterday's bound.
    expect(
      db.raw.prepare(`SELECT spent FROM token_wallet_state WHERE purpose = 'intro'`).get(),
    ).toEqual({ spent: null });
  });

  it("a link day is still shared: the server's figure, not the tier's or ceil's", async () => {
    // 5 over 3 devices: shares of 2, the third device gets the 1 left under the cap.
    const r = rig("FREE");
    r.srv.devices = 3;
    const dbs = [db, makeTestDb(), makeTestDb()];
    const counts: unknown[] = [];
    for (const [i, local] of dbs.entries()) {
      counts.push(await deviceWallet(r, `dev-${i}`, local).refill("link"));
    }
    expect(counts).toEqual([
      { kind: "issued", count: 2 },
      { kind: "issued", count: 2 },
      { kind: "issued", count: 1 },
    ]);
    dbs.slice(1).forEach(d => d.close());
  });

  it("a share stated wrongly twice in one refill is thrown as the server's refusal, never looped", async () => {
    const r = rig("FREE");
    const liar = new LocalTokenWallet({
      userId: ME,
      namespace: "devnet/test-ns",
      issue: async () => {
        throw refusal("INTRO_COUNT_MISMATCH", "count", false, { expected: 3 });
      },
      tier: async () => "FREE",
      sealer,
      db,
      now: () => r.clock.now,
    });
    await expect(liar.refill("intro")).rejects.toMatchObject({ code: "INTRO_COUNT_MISMATCH" });
    expect(db.raw.prepare(`SELECT COUNT(*) AS n FROM token_issue_pending`).get()).toEqual({ n: 0 });
  });
});

describe("verify tokens: a handle check's own day, under the lookup root", () => {
  it("issued as `verify`, proved under the LOOKUP pin and info, kept apart from the lookup tokens", async () => {
    const { wallet, srv } = rig("FREE");
    expect(await wallet.refill("verify")).toEqual({ kind: "issued", count: 30 });
    expect(JSON.parse(srv.calls[0])).toMatchObject({ purpose: "verify", key_epoch: 202611 });
    expect(rows("verify")).toHaveLength(30);
    expect(rows("lookup")).toHaveLength(0);
    const t = await wallet.take("verify");
    expect(t.purpose).toBe("verify");
    // MUTATION: a verify token's input or info of its own (not the lookup root's) and
    // directory.evaluate, which verifies under the lookup root, refuses every check.
    expect(
      toHex(
        evaluate(
          rootOf("lookup"),
          tokenInput("lookup", t.keyEpoch, t.nonce),
          tokenInfo("lookup", t.keyEpoch),
        ),
      ),
    ).toBe(toHex(t.output));
    // A take of the other purpose never hands out a verify token.
    await wallet.refill("lookup");
    expect((await wallet.take("lookup")).purpose).toBe("lookup");
    expect(rows("verify")).toHaveLength(29);
  });

  it("the daily refill asks verify's batch with the others", async () => {
    // MUTATION: leave verify out of TOKEN_PURPOSES and refillAll never issues it: the first
    // check of the day issues at the moment of a screen, under the account's name.
    const { wallet, srv } = rig("FREE");
    await wallet.refillAll();
    expect(srv.calls.map(c => JSON.parse(c).purpose).sort()).toEqual(
      ["intro", "link", "lookup", "verify"].sort(),
    );
  });

  it("none left is VERIFY_TOKENS_EXHAUSTED with the next issuance", async () => {
    const { wallet } = rig("FREE");
    await wallet.refill("verify");
    db.raw.prepare(`DELETE FROM token_wallet WHERE purpose = 'verify'`).run();
    await expect(wallet.take("verify")).rejects.toMatchObject({
      code: "VERIFY_TOKENS_EXHAUSTED",
      purpose: "verify",
      nextIssueAtMs: (Math.floor(NOV_9 / DAY) + 1) * DAY,
    });
  });
});

describe("handing out", () => {
  it("each token exactly once, across a restart, the oldest month first", async () => {
    // MUTATION: read without deleting in the same transaction and one token is handed to
    // two consumers (two redemptions linked by it).
    const { wallet, make, srv } = rig("FREE");
    await wallet.refill("intro");
    const seen = new Set<string>();
    for (let i = 0; i < 10; i++) seen.add((await wallet.take("intro")).tokenHash);
    const restarted = make();
    // Sequential: the test db has no write lane; on a device LocalDb serializes the takes'
    // transactions, which is what makes the read-and-delete one step.
    for (let i = 0; i < 10; i++) seen.add((await restarted.take("intro")).tokenHash);
    expect(seen.size).toBe(20);
    expect(rows("intro")).toEqual([]);
    expect(srv.calls).toHaveLength(1);
    // The day is issued: none left is TokensExhaustedError, with the next UTC day.
    await expect(restarted.take("intro")).rejects.toMatchObject({
      code: "INTRO_TOKENS_EXHAUSTED",
      purpose: "intro",
      nextIssueAtMs: (Math.floor(NOV_9 / DAY) + 1) * DAY,
    });
  });

  it("an empty wallet on a new day issues first, then hands out", async () => {
    const { wallet, srv } = rig("FREE");
    const t = await wallet.take("lookup");
    expect(redeemable(t)).toBe(true);
    expect(srv.calls).toHaveLength(1);
    expect(await wallet.count("lookup")).toBe(24);
  });

  it("an issuance that fails with tokens still held hands out a held one", async () => {
    const { wallet, srv, clock } = rig("FREE");
    await wallet.refill("lookup");
    clock.now += DAY;
    srv.wrongKey = false;
    const failing = new LocalTokenWallet({
      userId: ME,
      namespace: "devnet/test-ns",
      issue: async () => {
        throw Object.assign(new Error("offline"), { code: "TIMEOUT", retryable: true });
      },
      tier: async () => "FREE",
      sealer,
      db,
      now: () => clock.now,
    });
    expect((await failing.take("lookup")).purpose).toBe("lookup");
  });

  it("an issuance that fails with nothing held is the failure, not 'exhausted'", async () => {
    // MUTATION: map a failed issuance to TokensExhaustedError and "offline" reads as "used up".
    const { clock } = rig("FREE");
    const failing = new LocalTokenWallet({
      userId: ME,
      namespace: "devnet/test-ns",
      issue: async () => {
        throw Object.assign(new Error("offline"), { code: "TIMEOUT", retryable: true });
      },
      tier: async () => "FREE",
      sealer,
      db,
      now: () => clock.now,
    });
    await expect(failing.take("lookup")).rejects.toMatchObject({ code: "TIMEOUT" });
  });

  it("tokens of a month the server no longer takes are pruned", async () => {
    const { wallet, clock } = rig("FREE");
    await wallet.refill("lookup");
    clock.now = Date.UTC(2026, 11, 31, 12); // December: November is still the previous month
    expect(await wallet.count("lookup")).toBe(25);
    clock.now = Date.UTC(2027, 0, 2, 12); // January: November is gone
    expect(await wallet.count("lookup")).toBe(0);
  });
});

describe("at rest", () => {
  it("t and y are sealed under the wrap key; the row holds only what the wallet chooses by", async () => {
    // MUTATION: store t or y in clear and a copy of the database spends the account's tokens.
    const { wallet } = rig("FREE");
    await wallet.refill("intro");
    const before = rows("intro");
    const t = await wallet.take("intro");
    const row = before.find(r => r.token_hash === t.tokenHash)!;
    expect(Object.keys(row).sort()).toEqual(
      ["issued_at_ms", "key_epoch", "purpose", "sealed", "token_hash", "user_id"].sort(),
    );
    const sealed = String(row.sealed);
    for (const secret of [t.nonce, t.output]) {
      expect(sealed).not.toContain(toHex(secret));
      expect(sealed).not.toContain(toBase64(secret).slice(0, 20));
    }
    expect(() => openTokenSecret(sealed, new Uint8Array(32).fill(1), 96)).toThrow(/authenticate/);
    const pending = db.raw.prepare(`SELECT * FROM token_issue_pending`).all();
    expect(pending).toEqual([]);
  });
});
