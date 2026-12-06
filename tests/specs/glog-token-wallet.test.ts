/**
 * The group log's token wallet on this device
 * (`GlogTokenWallet`), the production `GlogTokenSource`.
 *
 * Real SQLite with the local migrations (0237), the real crypto core, the real at-rest sealing
 * under a TEST wrap key, and `log.issue` as the Go function behaves (`GroupLogDouble.logIssue`:
 * fixed batches of 64, GLOG_COUNT_MISMATCH {expected}, GLOG_KEY_DAY {current}, the same request
 * answered again with its first answer), evaluating RFC 9497 POPRF under the label's root
 * derived from a TEST seed, the key day as the info (`helpers/poprfServer.ts`). The build's pins
 * are that seed's (`scripts/token-keys-lib.cjs`), so every proof is checked for real.
 */
import * as core from "@/data/crypto/core";
import { toHex } from "@/data/crypto/utils/encoding";
import { tokenKeyId } from "@/data/crypto/v2/introToken";
import {
  glogDayOf,
  glogInfo,
  glogTokenInput,
  GlogTokenError,
  type GlogLabel,
} from "@/data/crypto/v2/glogToken";
import { openTokenSecret, sealTokenSecret } from "@/data/crypto/v2/secretStore";
import { GlogBudgetError, type GlogSpendToken } from "@/infrastructure/grouplog/transport";
import type { Tx } from "@/infrastructure/db";
import { InfraLifetime } from "@/infrastructure/infraLifetime";
import {
  GLOG_BATCH_GAP_MS,
  GLOG_TAKE_TX,
  GLOG_UNPACED_BATCHES,
  GLOG_WALLET_TX,
  GlogTokenWallet,
  GLOG_ON_DEMAND_WAIT_MAX_MS,
  pauseOnLifetime,
} from "@/infrastructure/tokens/GlogTokenWallet";
import type { TokenBatchSealer } from "@/infrastructure/tokens/TokenWallet";
import { AsyncLocalStorage } from "node:async_hooks";

import { GroupLogDouble } from "../helpers/groupLogDouble";
import { makeLocalDb } from "../helpers/localDb";
import { blindEvaluateBatch, deriveRootKey, evaluate } from "../helpers/poprfServer";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

jest.mock("@deployment/glogKeys", () => {
  const lib = require("../../scripts/token-keys-lib.cjs");
  return {
    "devnet/test-ns": lib.deriveRoots("glog", Uint8Array.from(Buffer.from("09".repeat(32), "hex"))),
  };
});

const SEED = Uint8Array.from(Buffer.from("09".repeat(32), "hex"));
const ROOT = (label: GlogLabel) =>
  deriveRootKey(SEED, new TextEncoder().encode(`anchat-glog-${label}-root-v1`));
const ME = "acct-glog-wallet-0f1e2d3c";
const DAY_MS = 86_400_000;
const NOV_15_10H = Date.UTC(2026, 10, 15, 10, 0, 0);
const WRAP = new Uint8Array(32).fill(0x5b);

const sealer: TokenBatchSealer = {
  seal: async b => sealTokenSecret(b, WRAP),
  sealMany: async items => items.map(b => sealTokenSecret(b, WRAP)),
  open: async (sealed, n) => openTokenSecret(sealed, WRAP, n),
};

let db: TestDb;
beforeAll(() => core.rngHealthCheck());
beforeEach(() => {
  db = makeTestDb();
});
afterEach(() => db.close());

/** What the wallet's database dependency is; a test may hand it the real, laned LocalDb. */
type WalletDb = ConstructorParameters<typeof GlogTokenWallet>[0]["db"];

/** One of the wallet's transactions, as the rig saw it. */
interface TxSeen {
  origin: string | null;
  statements: number;
}

/**
 * Whether the code running now was called from inside a wallet transaction's callback (its
 * async chain, across every `await`): a network call, a sealing or a wait made there would hold
 * the write lane for as long as it takes.
 */
const insideTx = new AsyncLocalStorage<true>();

function rig(opts: { random?: number; db?: WalletDb; pause?: GlogTokenWalletPause } = {}) {
  const clock = { now: NOV_15_10H };
  /** Calls off the database made from inside a transaction: none, ever. */
  const offDbInTx: string[] = [];
  const noteOffDb = (what: string) => {
    if (insideTx.getStore()) offDbInTx.push(what);
  };
  const double = new GroupLogDouble(() => clock.now);
  const calls: Array<{ label: GlogLabel; key_day: number; n: number; first: string }> = [];
  const faults = {
    loseNext: false,
    wrongKey: false,
    failNext: null as Error | null,
    /** From this request on (1-based), each waits for `hold` before the server answers. */
    holdFrom: null as number | null,
    hold: Promise.resolve(),
  };
  const issue = async (req: { label: GlogLabel; key_day: number; blinded: string[] }) => {
    noteOffDb("issue");
    calls.push({
      label: req.label,
      key_day: req.key_day,
      n: req.blinded.length,
      first: req.blinded[0],
    });
    if (faults.holdFrom !== null && calls.length >= faults.holdFrom) await faults.hold;
    if (faults.failNext) {
      const e = faults.failNext;
      faults.failNext = null;
      throw e;
    }
    const root = ROOT(faults.wrongKey ? (req.label === "write" ? "read" : "write") : req.label);
    const answer = double.logIssue(req, {
      keyId: tokenKeyId(ROOT(req.label).pk),
      evaluate: (blinded, info) => blindEvaluateBatch(root, blinded, info),
    });
    if (faults.loseNext) {
      faults.loseNext = false;
      throw Object.assign(new Error("TIMEOUT"), { code: "TIMEOUT", retryable: true });
    }
    return answer;
  };
  const slept: number[] = [];
  // The rest of an on-demand day, issued beside the take (the stack's job scope in production).
  const background: Array<Promise<void>> = [];
  const settle = async () => {
    for (let i = 0; i < background.length; i++) await background[i];
  };
  // The pauses between a day's batches (`GLOG_BATCH_GAP_MS`); over at once unless a test holds them.
  const paused: number[] = [];
  const txs: TxSeen[] = [];
  const wallet = new GlogTokenWallet({
    userId: ME,
    namespace: "devnet/test-ns",
    issue,
    sealer: {
      seal: b => (noteOffDb("seal"), sealer.seal(b)),
      sealMany: items => (noteOffDb("sealMany"), sealer.sealMany(items)),
      open: (s, n) => (noteOffDb("open"), sealer.open(s, n)),
    },
    db: watchedTransactions(opts.db ?? oneTransactionAtATime(db), txs),
    now: () => clock.now,
    random: () => opts.random ?? 0.5,
    sleep: async ms => {
      noteOffDb("sleep");
      slept.push(ms);
      clock.now += ms;
    },
    pause: async (ms, arm) => {
      noteOffDb("pause");
      paused.push(ms);
      return opts.pause ? opts.pause(ms, arm) : true;
    },
    background: (_label, work) => void background.push(work()),
  });
  return { clock, calls, faults, wallet, slept, paused, txs, offDbInTx, settle };
}

type GlogTokenWalletPause = (ms: number, arm: (wake: () => void) => () => void) => Promise<boolean>;

/**
 * Each transaction's origin and statement count, its callback run inside `insideTx` so a call
 * off the database made from it is seen.
 */
function watchedTransactions(d: WalletDb, seen: TxSeen[]): WalletDb {
  return {
    getFresh: (sql, args) => d.getFresh(sql, args),
    runInTransaction: (fn, txOpts) => {
      const entry: TxSeen = { origin: txOpts?.origin ?? null, statements: 0 };
      seen.push(entry);
      return d.runInTransaction(
        tx =>
          insideTx.run(true, () =>
            fn({
              get: (sql, args) => (entry.statements++, tx.get(sql, args)),
              getAll: (sql, args) => (entry.statements++, tx.getAll(sql, args)),
              execute: (sql, args) => (entry.statements++, tx.execute(sql, args)),
              emit: (topic, payload) => tx.emit(topic, payload),
            }),
          ),
        txOpts,
      );
    },
  };
}

/**
 * LocalDb's write lane, standing in: one transaction at a time, in order (the test database has
 * one connection and no lane, and a day issued beside a take opens transactions beside it).
 * The caller still gets its own transaction's outcome.
 */
function oneTransactionAtATime(d: TestDb): WalletDb {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    getFresh: (sql, args) => d.getFresh(sql, args),
    runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => {
      const mine = tail.then(() => d.runInTransaction(fn as never) as Promise<T>);
      tail = mine.then(
        () => undefined,
        () => undefined,
      );
      return mine;
    },
  };
}

/** Whether `p` settles within a few hundred turns of the event loop (no timers involved). */
async function settlesSoon(p: Promise<unknown>): Promise<boolean> {
  let done = false;
  void p.then(
    () => (done = true),
    () => (done = true),
  );
  for (let i = 0; i < 500 && !done; i++) await new Promise(r => setImmediate(r));
  return done;
}

const held = (label: GlogLabel, day: number) =>
  (
    db.raw
      .prepare(
        `SELECT COUNT(*) AS n FROM glog_token_wallet WHERE user_id = ? AND label = ? AND key_day = ?`,
      )
      .get(ME, label, day) as { n: number }
  ).n;

/** The server's own check at redemption: y is Evaluate(root, label ‖ t, info(day)). */
const redeemable = (label: GlogLabel, t: { keyDay: number; value: Uint8Array }) =>
  toHex(
    evaluate(ROOT(label), glogTokenInput(label, t.value.slice(0, 32)), glogInfo(label, t.keyDay)),
  ) === toHex(t.value.slice(32));

describe("on demand (only when none is held for today)", () => {
  it("issues today's whole fixed amount in batches of 64, hands a token out at once, and every token redeems", async () => {
    // MUTATION: a batch of any other size is refused GLOG_COUNT_MISMATCH by the server.
    // No delay a person waits on (it was U(0, 2 min), then U(0, 1 min)).
    // MUTATION: the wait put back (`60_000`) — the first token sleeps a quarter of a minute.
    expect(GLOG_ON_DEMAND_WAIT_MAX_MS).toBe(0);
    const { wallet, calls, slept, clock, settle } = rig({ random: 0.25 });
    const today = glogDayOf(clock.now);
    const [t] = await wallet.writeTokens(1);
    await settle();
    expect(calls.filter(c => c.label === "write")).toHaveLength(8);
    expect(calls.every(c => c.n === 64 && c.key_day === today)).toBe(true);
    expect(slept).toEqual([]);
    expect(t.keyDay).toBe(today);
    expect(redeemable("write", t)).toBe(true);
    expect(held("write", today)).toBe(511);
    const r = await wallet.readToken();
    await settle();
    expect(redeemable("read", r)).toBe(true);
    expect(calls.filter(c => c.label === "read")).toHaveLength(32);
    expect(held("read", today)).toBe(2047);
  });

  it.each([
    ["read", (w: GlogTokenWallet) => w.readToken().then(t => [t])],
    ["write", (w: GlogTokenWallet) => w.writeTokens(1)],
  ] as const)(
    "hands the first %s token out after the FIRST stored batch, and issues the rest of the day beside it",
    async (label, take) => {
      // An invitee's first read waited for all 32 batches (35-70 s) and its
      // socket closed under it. MUTATION: a take that awaits the whole day never returns while
      // the second batch is held.
      const { wallet, calls, slept, clock, faults, settle } = rig({ random: 0.5 });
      const today = glogDayOf(clock.now);
      let release!: () => void;
      faults.hold = new Promise<void>(r => (release = r));
      faults.holdFrom = 2;
      const taken = take(wallet);
      expect(await settlesSoon(taken)).toBe(true);
      const [t] = (await taken) as GlogSpendToken[];
      expect(redeemable(label, t)).toBe(true);
      // One batch answered, the second asked and held; nothing waited.
      expect(calls).toHaveLength(2);
      expect(held(label, today)).toBe(63);
      expect(slept).toEqual([]);
      release();
      await settle();
      const all = label === "read" ? 32 : 8;
      expect(calls).toHaveLength(all);
      expect(held(label, today)).toBe(all * 64 - 1);
      // The day is done: the next take waits for nothing and asks for nothing.
      await take(wallet);
      expect(calls).toHaveLength(all);
      expect(slept).toHaveLength(0);
    },
  );

  it("resumes a day whose background issuance failed from the batches already stored", async () => {
    // MUTATION: a failure that marks the day done (or drops what was stored) leaves a device
    // without tokens for the rest of the day.
    const { wallet, calls, clock, faults, settle } = rig();
    const today = glogDayOf(clock.now);
    let release!: () => void;
    faults.hold = new Promise<void>(r => (release = r));
    faults.holdFrom = 3;
    await wallet.readToken();
    // Batch 3 asked and held (the batches after the first come after a pause).
    for (let i = 0; i < 500 && calls.length < 3; i++) await new Promise(r => setImmediate(r));
    faults.failNext = Object.assign(new Error("TIMEOUT"), { code: "TIMEOUT", retryable: true });
    release();
    await settle();
    // Batch 3 lost its answer: two batches held, its request kept to be sent again.
    expect(held("read", today)).toBe(127);
    expect(db.raw.prepare(`SELECT request FROM glog_token_issue_pending`).all()).toHaveLength(1);
    faults.holdFrom = null;
    await wallet.readToken();
    // 126 held: the take found enough and asked nothing.
    expect(calls).toHaveLength(3);
  });

  it("hands a token out exactly once, and refuses by budget past the day's amount without asking again", async () => {
    // MUTATION: a take that reads without deleting hands the same token to two calls (linkable).
    const { wallet, calls } = rig();
    const a = await wallet.writeTokens(500);
    const b = await wallet.writeTokens(12);
    const all = [...a, ...b].map(t => toHex(t.value));
    expect(new Set(all).size).toBe(512);
    const before = calls.length;
    await expect(wallet.writeTokens(1)).rejects.toBeInstanceOf(GlogBudgetError);
    // The day is done: no more issuance asked for it.
    expect(calls.length).toBe(before);
  });

  it("does not hand out tomorrow's tokens today, and drops yesterday's at the turn", async () => {
    // MUTATION: a take that ignores the key day redeems a token the server refuses GLOG_KEY_DAY.
    const { wallet, clock, settle } = rig({ random: 0 });
    const today = glogDayOf(clock.now);
    clock.now = today * DAY_MS + 1;
    await wallet.prefetchDue(); // the drawn time is the day's start: due at once
    expect(held("write", today + 1)).toBe(512);
    expect(held("write", today)).toBe(0);
    await wallet.writeTokens(1); // today's, on demand
    await settle();
    expect(held("write", today + 1)).toBe(512);
    clock.now += DAY_MS;
    const [t] = await wallet.writeTokens(1);
    expect(t.keyDay).toBe(today + 1);
    expect(held("write", today)).toBe(0);
  });
});

describe("the prefetch (tomorrow's, at a random time today)", () => {
  it("draws the time once per day and keeps it across restarts, then fetches tomorrow's both labels", async () => {
    // MUTATION: re-drawing at every start puts the issuance next to an app launch.
    const { wallet, calls, clock } = rig({ random: 0.75 });
    const today = glogDayOf(clock.now);
    const first = await wallet.prefetchDue();
    expect(first.nextAtMs).toBe(today * DAY_MS + 0.75 * DAY_MS);
    expect(calls).toHaveLength(0);
    // Another wallet over the same database (a restart) finds the time drawn.
    const restarted = rig({ random: 0.1 });
    restarted.clock.now = clock.now;
    expect((await restarted.wallet.prefetchDue()).nextAtMs).toBe(first.nextAtMs);
    clock.now = first.nextAtMs;
    const done = await wallet.prefetchDue();
    expect(done.nextAtMs).toBe((today + 1) * DAY_MS);
    expect(calls.every(c => c.key_day === today + 1)).toBe(true);
    expect(held("write", today + 1)).toBe(512);
    expect(held("read", today + 1)).toBe(2048);
    // Done for tomorrow: asking again issues nothing.
    const n = calls.length;
    await wallet.prefetchDue();
    expect(calls.length).toBe(n);
  });
});

describe("refusals and lost answers", () => {
  it("sends THE SAME request again after a lost answer, and the server answers what it first gave", async () => {
    // MUTATION: a fresh request after a lost answer spends a batch of the day for nothing.
    const { wallet, calls, faults, settle } = rig();
    faults.loseNext = true;
    await expect(wallet.writeTokens(1)).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(db.raw.prepare(`SELECT request FROM glog_token_issue_pending`).all()).toHaveLength(1);
    const t = await wallet.writeTokens(1);
    await settle();
    expect(t).toHaveLength(1);
    // The same blinded elements: the request written down before it was sent, sent again.
    expect(calls[1]).toEqual(calls[0]);
    expect(held("write", calls[0].key_day)).toBe(511);
  });

  it("waits out a rate limit's own retry_after and sends THE SAME request again", async () => {
    // MUTATION: the refusal thrown at once → the next batch asks again into the same limit.
    const { wallet, calls, faults, slept, settle } = rig();
    faults.failNext = Object.assign(
      new Error("rate limit exceeded (scope=per_ip, retry_after=1.5s)"),
      { code: "RATE_LIMITED", retryable: true, details: { retry_after: 1.5 } },
    );
    const t = await wallet.writeTokens(1);
    await settle();
    expect(t).toHaveLength(1);
    expect(slept[0]).toBe(1500);
    // MUTATION: a fresh request after the wait spends a batch of the day for nothing.
    expect(calls[1]).toEqual(calls[0]);
  });

  it("re-selects the key day once from GLOG_KEY_DAY next to its own, and refuses one further away by name", async () => {
    const { wallet, calls, faults, clock } = rig();
    const today = glogDayOf(clock.now);
    faults.failNext = Object.assign(new Error("GLOG_KEY_DAY"), {
      code: "GLOG_KEY_DAY",
      details: { current: today + 5 },
    });
    await expect(wallet.writeTokens(1)).rejects.toMatchObject({ code: "GLOG_KEY_DAY_IMPLAUSIBLE" });
    expect(calls).toHaveLength(1);
    expect(db.raw.prepare(`SELECT * FROM glog_token_issue_pending`).all()).toHaveLength(0);
  });

  it("drops a batch whose proof does not verify under the pinned root, by name, holding no token", async () => {
    // MUTATION: storing before the proof is checked holds tokens a per-account key made.
    const { wallet, faults, clock } = rig();
    faults.wrongKey = true;
    await expect(wallet.writeTokens(1)).rejects.toBeInstanceOf(GlogTokenError);
    expect(held("write", glogDayOf(clock.now))).toBe(0);
    expect(db.raw.prepare(`SELECT * FROM glog_token_issue_pending`).all()).toHaveLength(0);
  });

  it("marks the day done on GLOG_COUNT_MISMATCH with expected 0 (another run took it)", async () => {
    const { wallet, faults, clock } = rig();
    faults.failNext = Object.assign(new Error("GLOG_COUNT_MISMATCH"), {
      code: "GLOG_COUNT_MISMATCH",
      details: { reason: "issued", expected: 0 },
    });
    await expect(wallet.readToken()).rejects.toBeInstanceOf(GlogBudgetError);
    const day = db.raw
      .prepare(`SELECT done FROM glog_token_days WHERE label = 'read' AND key_day = ?`)
      .get(glogDayOf(clock.now)) as { done: number };
    expect(day.done).toBe(1);
  });
});

// Seen on a Pixel: a public group opened while the wallet refilled took
// seconds to show its messages. The refill was 20 `log.issue` back to back, and after each a
// 70-statement transaction, unlabelled, that held the write lane 0.3-6 s; the chat window's
// reads waited 6.6-11 s behind it.
describe("the refill and the write lane", () => {
  it("labels every transaction and keeps each to a handful of statements, nothing off the database awaited inside", async () => {
    // MUTATIONS: one INSERT per token (or one DELETE per token taken) → 60+ statements in one
    // transaction; an origin dropped → an unlabelled turn; the take labelled as the background
    // → a send's wait for its tokens no longer said; the sealing (or `log.issue`) moved into the
    // store's transaction → a call off the database inside it.
    const { wallet, txs, offDbInTx, clock, settle } = rig();
    await wallet.writeTokens(1);
    await settle();
    await wallet.writeTokens(100);
    clock.now = glogDayOf(clock.now) * DAY_MS + DAY_MS - 1;
    await wallet.prefetchDue();
    expect(txs.length).toBeGreaterThan(16);
    // The two takes are a person's; every other transaction is the refill's.
    expect(txs.filter(t => t.origin === GLOG_TAKE_TX.origin)).toHaveLength(2);
    expect(
      txs.every(t => t.origin === GLOG_TAKE_TX.origin || t.origin === GLOG_WALLET_TX.origin),
    ).toBe(true);
    expect(Math.max(...txs.map(t => t.statements))).toBeLessThanOrEqual(8);
    expect(offDbInTx).toEqual([]);
  });

  it("lets the chat window's reads in after at most one short refill transaction (the real lane)", async () => {
    // The real LocalDb over real SQLite: each statement is a turn of the event loop, as a native
    // call is, so the statements a transaction holds the lane for are what a read ahead of the
    // queue (`freshReadsAhead("chat-window")`) waits for. MUTATION: one INSERT per token → a read
    // asked during a batch's store waits for ~70 statements.
    const local = await makeLocalDb();
    try {
      const chatWindow = local.db.freshReadsAhead("chat-window");
      const waitedStatements: number[] = [];
      const laned: WalletDb = {
        getFresh: (sql, args) => local.db.getFresh(sql, args as never),
        runInTransaction: (fn, txOpts) =>
          local.db.runInTransaction(tx => {
            // The chat opens now, while this refill transaction holds the lane.
            const at = local.executed.length;
            void chatWindow
              .getFresh(`SELECT 1 AS one`)
              .then(() => waitedStatements.push(local.executed.length - at));
            return fn(tx);
          }, txOpts),
      };
      const { wallet, calls, settle } = rig({ db: laned });
      await wallet.writeTokens(1);
      await settle();
      expect(calls).toHaveLength(8);
      expect(waitedStatements.length).toBeGreaterThan(8);
      // BEGIN, the statements, COMMIT.
      expect(Math.max(...waitedStatements)).toBeLessThanOrEqual(10);
    } finally {
      await local.close();
    }
  }, 30_000); // real SQLite and real token crypto: ~2 s alone, several times that in the full suite

  it("spreads the rest of a day: the first batches back to back, then a pause before each", async () => {
    // 20 batches back to back. MUTATIONS: no pause → `paused` is empty; the
    // first batches paced too → a normal day's first uses cut a pause, and its moment says so.
    expect(GLOG_UNPACED_BATCHES).toBe(2);
    const { wallet, calls, paused, settle } = rig();
    await wallet.writeTokens(1);
    await settle();
    expect(calls).toHaveLength(8);
    expect(paused).toEqual(Array(8 - GLOG_UNPACED_BATCHES).fill(GLOG_BATCH_GAP_MS));
  });

  it("ends the pause for a take that finds too few, and pauses again after its batch", async () => {
    // MUTATION: a take that does not wake a pausing issuance waits out the whole pause.
    const wakes: string[] = [];
    let closing = false;
    let release: () => void = () => undefined;
    const { wallet, calls, clock, paused, settle } = rig({
      // Held until woken, or until the test ends it (the stack closing).
      pause: (_ms, arm) =>
        new Promise<boolean>(resolve => {
          const off = arm(() => {
            wakes.push("woken");
            off();
            resolve(true);
          });
          release = () => {
            off();
            resolve(!closing);
          };
        }),
    });
    const today = glogDayOf(clock.now);
    await wallet.writeTokens(1);
    // The unpaced batches stored, the issuance pausing before the third.
    for (let i = 0; i < 500 && paused.length < 1; i++) await new Promise(r => setImmediate(r));
    expect(calls).toHaveLength(2);
    const more = wallet.writeTokens(150);
    expect(await settlesSoon(more)).toBe(true);
    expect(wakes).toEqual(["woken"]);
    expect(calls).toHaveLength(3);
    expect(held("write", today)).toBe(191 - 150);
    // Pausing again: no take waits now.
    for (let i = 0; i < 500 && paused.length < 2; i++) await new Promise(r => setImmediate(r));
    expect(paused).toHaveLength(2);
    expect(calls).toHaveLength(3);
    closing = true;
    release();
    await settle();
  });

  it("stops between batches when the stack closes, and the next take resumes the day", async () => {
    // MUTATION: a closing stack's pause ignored → every batch of the day still asked.
    let closing = true;
    const { wallet, calls, clock, settle } = rig({ pause: async () => !closing });
    const today = glogDayOf(clock.now);
    await wallet.writeTokens(1);
    await settle();
    expect(calls).toHaveLength(GLOG_UNPACED_BATCHES);
    closing = false;
    await wallet.writeTokens(200);
    await settle();
    expect(calls).toHaveLength(8);
    expect(held("write", today)).toBe(512 - 201);
  });
});

// A paced run can cross 00:00. It must not go on issuing the old day (worth
// nothing now), nor, corrected by the server, the new day beside the run a take of that day starts.
describe("a run and the day it issues", () => {
  it("ends a run whose day has passed during a pause, and the new day's take issues the new day once", async () => {
    // MUTATION: no look at the day after the pause → the old day's remaining batches are asked
    // after midnight (each refused GLOG_KEY_DAY by the server and issued again as the new day).
    let crossed = false;
    const { wallet, calls, clock, settle } = rig({
      pause: async () => {
        if (!crossed) {
          crossed = true;
          clock.now = (glogDayOf(clock.now) + 1) * DAY_MS + 1;
        }
        return true;
      },
    });
    const today = glogDayOf(clock.now);
    await wallet.writeTokens(1);
    await settle();
    expect(calls.map(c => c.key_day)).toEqual([today, today]);
    const [t] = await wallet.writeTokens(1);
    await settle();
    expect(t.keyDay).toBe(today + 1);
    expect(calls.filter(c => c.key_day === today + 1)).toHaveLength(8);
    expect(calls).toHaveLength(10);
    expect(held("write", today + 1)).toBe(511);
  });

  it("hands a day the server corrects to that day's own run, so one issuer issues it", async () => {
    // MUTATION: the run goes on as the corrected day under its first day's key → a take of the
    // corrected day starts a second issuer of it beside the first.
    const { wallet, calls, clock, faults, settle } = rig();
    const today = glogDayOf(clock.now);
    faults.failNext = Object.assign(new Error("GLOG_KEY_DAY"), {
      code: "GLOG_KEY_DAY",
      details: { current: today + 1 },
    });
    // This device's day had no batch: the take refuses by budget, the server's day is issued.
    const first = wallet.writeTokens(1);
    await expect(first).rejects.toBeInstanceOf(GlogBudgetError);
    // The server's day comes here while its run may still be in flight: the same run, not a second.
    clock.now = (today + 1) * DAY_MS + 1;
    const [t] = await wallet.writeTokens(1);
    await settle();
    expect(t.keyDay).toBe(today + 1);
    expect(calls.filter(c => c.key_day === today + 1)).toHaveLength(8);
    const day = db.raw
      .prepare(`SELECT issued FROM glog_token_days WHERE label = 'write' AND key_day = ?`)
      .get(today + 1) as { issued: number };
    expect(day.issued).toBe(512);
  });
});

describe("the pause on the stack's lifetime (`pauseOnLifetime`, CompositionRoot's wiring)", () => {
  it("goes on after the gap, goes on at once when woken, and stops when the stack closes", async () => {
    // MUTATIONS: `closing` not read → a teardown's pause answers true and the run asks on;
    // `arm` not passed to the wait → a take's wake is lost and the gap is waited out.
    const lifetime = new InfraLifetime();
    const pause = pauseOnLifetime(lifetime);
    expect(await pause(5, () => () => undefined)).toBe(true);
    let wake: () => void = () => undefined;
    const woken = pause(60_000, w => {
      wake = w;
      return () => undefined;
    });
    wake();
    expect(await settlesSoon(woken)).toBe(true);
    expect(await woken).toBe(true);
    const closed = pause(60_000, () => () => undefined);
    lifetime.close();
    expect(await settlesSoon(closed)).toBe(true);
    expect(await closed).toBe(false);
  });
});

describe("pins", () => {
  it("refuses before any request when the build pins no root for the namespace (GLOG_KEY_NOT_PINNED)", async () => {
    // An overlay whose keys/glogKeys.json pins nothing yet (before `pnpm token-keys`).
    const calls: unknown[] = [];
    const w = new GlogTokenWallet({
      userId: ME,
      namespace: "devnet/unpinned-ns",
      issue: async r => {
        calls.push(r);
        return null;
      },
      sealer,
      db,
      now: () => NOV_15_10H,
      random: () => 0,
      sleep: async () => undefined,
      pause: async () => true,
      background: (_label, work) => void work(),
    });
    await expect(w.writeTokens(1)).rejects.toMatchObject({ code: "GLOG_KEY_NOT_PINNED" });
    expect(calls).toHaveLength(0);
  });
});
