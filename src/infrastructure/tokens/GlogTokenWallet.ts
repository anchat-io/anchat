/**
 * The group log's tokens on this device: what
 * a private group's log is paid with. The log's functions take no session, so a WRITE
 * token pays for an entry, a slot or a box (one per started 16 KiB) and a READ token for
 * one read call. The tokens are issued blind through the router, so a log call names no
 * account. The crypto is `glogToken.ts` (RFC 9497 POPRF under the label's pinned root and
 * the server's UTC day); this is the wallet.
 *
 * It keeps the intro wallet's structure (`TokenWallet.ts`): a batch is written down before
 * it is sent and a lost answer is asked again with THE SAME request; no token exists unless
 * the batch's proof holds under the pinned root; a token is handed out exactly once, deleted
 * in the transaction that reads it, and never offered again whatever its redemption did;
 * `t ‖ y` is sealed under the account's wrap key. What differs is the calendar:
 *
 * - A FIXED amount per key day, used or not (512 write, 2,048 read), in batches of 64, so the
 *   daily count the server keeps per device says nothing of activity.
 * - PREFETCHED: tomorrow's tokens are fetched at a random time today, drawn once per day and
 *   kept (`glog_token_prefetch`), so an issuance does not sit next to an app launch or an
 *   append (`prefetchDue`, run by the composition root's scheduler).
 * - ON DEMAND only when this device holds none for today (an invitee, a device back from days
 *   offline): today's tokens are fetched, and none is handed out before a random U(0, 1 min)
 *   has passed (`usable_after_ms`, drawn at the day's first batch). Stated by the design: that
 *   issuance still precedes the first use. The caller waits for the batches that cover
 *   what it asked for (the first one, for a read), never for the whole day: the rest is issued
 *   beside it (`background`), one issuance per (label, day), a failure said by name
 *   (`glog_wallet.issue_failed`), and resumed from the batches already stored (its request kept,
 *   sent again) by the next take that finds too few (an invitee's first read
 *   waited for 32 batches, 35-70 s, and a socket closing under it lost the follow).
 * - PACED: a run's batches after its first two come `GLOG_BATCH_GAP_MS` apart unless a take is
 *   waiting, and each is stored in one short transaction labelled `glog-tokens` (back to back, they held the write lane for seconds while a chat opened).
 * - Redeemed only on the key day: `writeTokens` / `readToken` hand out today's tokens only;
 *   tomorrow's wait for tomorrow, and older ones are worth nothing and go.
 * - The key day is chosen from the server clock (`now`); a `GLOG_KEY_DAY { current }` is taken
 *   once per batch, and only for a day next to this device's own (`correctedGlogKeyDay`,
 *   `GLOG_KEY_DAY_IMPLAUSIBLE` otherwise).
 *
 * A build that pins no root for the namespace refuses before any request, by name
 * (`GLOG_KEY_NOT_PINNED`, `pinnedGlogRoot`): the overlay's `keys/glogKeys.json` is empty until the
 * owner runs `pnpm token-keys`, and with it this wallet issues nothing and says so.
 */

import { fromBase64 } from "@/data/crypto/utils/encoding";
import {
  correctedGlogKeyDay,
  finishGlogIssue,
  GLOG_MAX_BATCH,
  GLOG_NONCE_BYTES,
  GLOG_TOKENS_PER_DAY,
  glogDayOf,
  glogTokenHash,
  glogTokenInput,
  GlogTokenError,
  prepareGlogIssue,
  type GlogIssueAnswer,
  type GlogIssueRequest,
  type GlogLabel,
  type GlogToken,
  type PendingGlogIssue,
} from "@/data/crypto/v2/glogToken";
import type { SqlArg, Tx, TxOptions } from "@/infrastructure/db";
import {
  GlogBudgetError,
  type GlogSpendToken,
  type GlogTokenSource,
} from "@/infrastructure/grouplog/transport";
import { honouringRetryAfter } from "@/infrastructure/grouplog/rateLimit";
import { logger } from "@/infrastructure/logger";
import { tokenCallRetryable, tokenRefusalOf, type TokenBatchSealer } from "./TokenWallet";

/** The router op that issues the log's tokens (`log-issue`, session-bound, finished account). */
export const GLOG_ISSUE_OP = "log.issue";

/**
 * An on-demand issuance is used at once (no delay a person
 * waits on; it was U(0, 2 min), then U(0, 1 min)).
 */
export const GLOG_ON_DEMAND_WAIT_MAX_MS = 0;

/**
 * Every refill transaction of the wallet says it is the wallet's, a background turn (`LocalDb`'s
 * `BACKGROUND_ORIGINS`): a test on a phone showed its refill as `db.unlabelled_tx_held`, and a
 * chat's waits as "behind unlabelled", so nobody could tell what held the lane.
 */
export const GLOG_WALLET_TX: TxOptions = { origin: "glog-tokens" };

/**
 * A take's transaction: a send or a read is waiting on it, so it is NOT a background origin and
 * `db.lane_waited` says every wait it had.
 */
export const GLOG_TAKE_TX: TxOptions = { origin: "glog-take" };

/**
 * The pause between two batches of one issuance while no take is waiting for the next (Pixel): a day issued back to back is up to 40 `log.issue` calls, each followed by
 * its proof check and its sealing on the JS thread and a transaction on the write lane, and a
 * public group opened in the middle of it waited seconds for its window. The day's amount is
 * fixed, so it is spread instead, over a few minutes for a whole day.
 *
 * What the pace shows the server: the batches come at a fixed gap, except that a take finding
 * too few tokens ends the pause (`untilHeld`), so the moment of that batch says this device ran
 * short then. The first `GLOG_UNPACED_BATCHES` come back to back, so a normal day's first uses
 * draw on them and cut no pause. The tokens themselves are blind: none can be linked to the send
 * or read that spends it.
 */
export const GLOG_BATCH_GAP_MS = 5_000;

/** A run's first batches, issued back to back before any pause (`GLOG_BATCH_GAP_MS`). */
export const GLOG_UNPACED_BATCHES = 2;

/**
 * Rows per INSERT or DELETE: a batch's tokens go in ONE statement, not one each. Each statement
 * in a transaction is a round trip to the native side, and between two of them the JS thread
 * runs whatever else is ready, so a 70-statement store held the lane 6 s while a chat mounted. 64 rows of 6 arguments stay well under SQLite's bound on arguments.
 */
const ROWS_PER_STATEMENT = 64;

const DAY_MS = 86_400_000;
/** `t ‖ y`: what a token is redeemed with, and what `GlogSpendToken.value` carries. */
const SECRET_BYTES = GLOG_NONCE_BYTES + 64;
/** A pending batch's item at rest: nonce ‖ blind. */
const ITEM_BYTES = GLOG_NONCE_BYTES + 32;

export interface GlogTokenWalletDeps {
  userId: string;
  /** The network-qualified namespace (`ENV.NAMESPACE_ID`, `<network>/<namespace>`) its pins are read by. */
  namespace: string;
  /** `log.issue` on the account's own socket: the answer, or the server's refusal thrown (`RpcError`). */
  issue: (request: GlogIssueRequest) => Promise<unknown>;
  sealer: TokenBatchSealer;
  db: {
    getFresh: <T>(sql: string, args?: readonly SqlArg[]) => Promise<T | null>;
    runInTransaction: <T>(fn: (tx: Tx) => Promise<T>, opts?: TxOptions) => Promise<T>;
  };
  /** Server time (ms): the key day is the server's UTC day. */
  now: () => number;
  /** U(0, 1): the prefetch time and the on-demand wait. */
  random: () => number;
  sleep: (ms: number) => Promise<void>;
  /**
   * Wait `ms` between two batches of a day (`GLOG_BATCH_GAP_MS`), or until the callback `arm`
   * registers is called (a take wants the next batch now), whichever is first; `arm` answers how
   * to unregister it. Answers false when the stack is closing: the issuance stops there, and the
   * next take resumes it from the batches stored.
   */
  pause: (ms: number, arm: (wake: () => void) => () => void) => Promise<boolean>;
  /**
   * Run the rest of a day's on-demand issuance beside the take that started it (a job of the
   * stack, ended and awaited by its shutdown). `work` never rejects: its failure is said here.
   */
  background: (label: string, work: () => Promise<void>) => void;
}

interface DayRow {
  issued: number;
  done: number;
  usable_after_ms: number;
}

interface PendingRow {
  request: string;
  sealed_items: string;
}

export class GlogTokenWallet implements GlogTokenSource {
  /** One issuance per (label, key day) at a time. */
  private readonly issuing = new Map<string, Promise<void>>();
  /** Takes waiting for the next batch of an issuance in flight, by (label, key day). */
  private readonly batchWaiters = new Map<string, Set<() => void>>();
  /** An issuance pausing between two batches, by (label, key day): calling it ends the pause. */
  private readonly pausedIssuance = new Map<string, () => void>();

  constructor(private readonly deps: GlogTokenWalletDeps) {}

  private today(): number {
    return glogDayOf(this.deps.now());
  }

  // ── handing out (the write loop's and the reader's `GlogTokenSource`) ──────

  /** `n` write tokens of the server's today, or `GlogBudgetError` (reason `tokens`) when too few are held. */
  writeTokens(n: number): Promise<GlogSpendToken[]> {
    return this.take("write", n);
  }

  async readToken(): Promise<GlogSpendToken> {
    const [t] = await this.take("read", 1);
    return t;
  }

  private async take(label: GlogLabel, n: number): Promise<GlogSpendToken[]> {
    if (!Number.isInteger(n) || n < 1) throw new RangeError(`glog wallet: ${n} tokens`);
    const day = this.today();
    // None, or too few, held for today: today's issuance, until it covers `n` or ends.
    await this.untilHeld(label, day, n);
    const state = await this.dayRow(label, day);
    const wait = (state?.usable_after_ms ?? 0) - this.deps.now();
    if (wait > 0) await this.deps.sleep(wait);
    const rows = await this.deps.db.runInTransaction(async tx => {
      await this.prune(tx);
      const picked = await tx.getAll<{ token_hash: string; sealed: string }>(
        `SELECT token_hash, sealed FROM glog_token_wallet
          WHERE user_id = ? AND label = ? AND key_day = ?
          ORDER BY issued_at_ms ASC, token_hash ASC LIMIT ?`,
        [this.deps.userId, label, day, n],
      );
      if (picked.length < n) return null;
      for (const part of chunks(picked)) {
        await tx.execute(
          `DELETE FROM glog_token_wallet WHERE token_hash IN (${part.map(() => "?").join(", ")})`,
          part.map(r => r.token_hash),
        );
      }
      return picked;
    }, GLOG_TAKE_TX);
    if (!rows) {
      throw new GlogBudgetError(
        `the wallet holds fewer than ${n} ${label} tokens of day ${day}`,
        "tokens",
      );
    }
    const out: GlogSpendToken[] = [];
    for (const r of rows) {
      const value = await this.deps.sealer.open(r.sealed, SECRET_BYTES);
      const input = glogTokenInput(label, value.slice(0, GLOG_NONCE_BYTES));
      if (glogTokenHash(day, input) !== r.token_hash) {
        throw new Error("glog wallet: a sealed token is not the token its row names");
      }
      out.push({ keyDay: day, value });
    }
    return out;
  }

  /**
   * Wait until `n` of `day` are held, the day is done, or its issuance ended — whichever comes
   * first. The issuance runs on beside the caller once it holds enough; it is asked for only
   * while too few are held and the day is not done. An issuance that fails is thrown here (and
   * said by its background job); one that ended without covering `n` (a corrected key day, a
   * day already issued elsewhere) leaves the take to refuse by budget.
   */
  private async untilHeld(label: GlogLabel, day: number, n: number): Promise<void> {
    const key = `${label}:${day}`;
    for (;;) {
      if ((await this.count(label, day)) >= n) return;
      const state = await this.dayRow(label, day);
      if (state?.done === 1) return;
      const run = this.ensureDay(label, day, "today");
      let stop: () => void = () => undefined;
      const stored = new Promise<"stored">(resolve => {
        const waiter = () => resolve("stored");
        const set = this.batchWaiters.get(key) ?? new Set<() => void>();
        set.add(waiter);
        this.batchWaiters.set(key, set);
        stop = () => set.delete(waiter);
      });
      // A take is waiting: the issuance does not finish its pause first.
      this.pausedIssuance.get(key)?.();
      try {
        if ((await Promise.race([stored, run.then(() => "ended" as const)])) === "ended") return;
      } finally {
        stop();
      }
    }
  }

  /** Unspent tokens of `label` held for `day` (today's by default). */
  async count(label: GlogLabel, day = this.today()): Promise<number> {
    const row = await this.deps.db.getFresh<{ n: number }>(
      `SELECT COUNT(*) AS n FROM glog_token_wallet WHERE user_id = ? AND label = ? AND key_day = ?`,
      [this.deps.userId, label, day],
    );
    return row?.n ?? 0;
  }

  /** Tokens of a day the server no longer redeems are worth nothing: gone, with their bookkeeping. */
  private async prune(tx: Tx): Promise<void> {
    const today = this.today();
    await tx.execute(`DELETE FROM glog_token_wallet WHERE user_id = ? AND key_day < ?`, [
      this.deps.userId,
      today,
    ]);
    await tx.execute(`DELETE FROM glog_token_days WHERE user_id = ? AND key_day < ?`, [
      this.deps.userId,
      today,
    ]);
    await tx.execute(`DELETE FROM glog_token_issue_pending WHERE user_id = ? AND key_day < ?`, [
      this.deps.userId,
      today,
    ]);
  }

  // ── the prefetch ────────────────────────────────────────────────────────────

  /**
   * Fetch tomorrow's tokens of both labels when the day's prefetch time has come; draw that
   * time (a random moment of today, kept) when none is drawn for tomorrow yet. Answers when
   * to ask again: the drawn time, or the next day's start once tomorrow's are held.
   */
  async prefetchDue(): Promise<{ nextAtMs: number }> {
    const now = this.deps.now();
    const today = glogDayOf(now);
    const tomorrow = today + 1;
    let row = await this.deps.db.getFresh<{ key_day: number; at_ms: number }>(
      `SELECT key_day, at_ms FROM glog_token_prefetch WHERE user_id = ?`,
      [this.deps.userId],
    );
    if (!row || row.key_day !== tomorrow) {
      const atMs = today * DAY_MS + Math.floor(this.deps.random() * DAY_MS);
      await this.deps.db.runInTransaction(
        tx =>
          tx.execute(
            `INSERT INTO glog_token_prefetch (user_id, key_day, at_ms) VALUES (?, ?, ?)
           ON CONFLICT(user_id) DO UPDATE SET key_day = excluded.key_day, at_ms = excluded.at_ms`,
            [this.deps.userId, tomorrow, atMs],
          ),
        GLOG_WALLET_TX,
      );
      row = { key_day: tomorrow, at_ms: atMs };
    }
    if (now < row.at_ms) return { nextAtMs: row.at_ms };
    for (const label of ["write", "read"] as const) {
      const state = await this.dayRow(label, tomorrow);
      if (state?.done === 1) continue;
      await this.ensureDay(label, tomorrow, "tomorrow");
    }
    return { nextAtMs: (today + 1) * DAY_MS };
  }

  // ── issuance ────────────────────────────────────────────────────────────────

  private async dayRow(label: GlogLabel, day: number): Promise<DayRow | null> {
    return this.deps.db.getFresh<DayRow>(
      `SELECT issued, done, usable_after_ms FROM glog_token_days
        WHERE user_id = ? AND label = ? AND key_day = ?`,
      [this.deps.userId, label, day],
    );
  }

  /**
   * Every batch still owed of `day`'s fixed amount, one issuance per (label, day) at a time,
   * run as a background job: a caller awaits it when it wants all of it (the prefetch), or only
   * its next batch (`untilHeld`). Its failure reaches whoever awaits it and is said by name.
   */
  private ensureDay(
    label: GlogLabel,
    day: number,
    which: "today" | "tomorrow",
    dayCorrected = false,
  ): Promise<void> {
    const key = `${label}:${day}`;
    const running = this.issuing.get(key);
    if (running) return running;
    const run = this.issueDay(label, day, which, dayCorrected);
    this.issuing.set(key, run);
    const settled = run.then(
      () => {
        this.issuing.delete(key);
      },
      (err: unknown) => {
        this.issuing.delete(key);
        logger.warn("glog_wallet.issue_failed", {
          label,
          key_day: day,
          which,
          error: err instanceof Error ? err.message : String(err),
        });
      },
    );
    this.deps.background(`glog_wallet.issue_${label}`, () => settled);
    return run;
  }

  /** A batch of `key` was stored: the takes waiting on it look again. */
  private batchStored(key: string): void {
    const set = this.batchWaiters.get(key);
    if (!set) return;
    this.batchWaiters.delete(key);
    for (const waiter of set) waiter();
  }

  /**
   * A run issues ONE key day, under that day's key (`label:day`): a day it no longer may issue
   * ends it, and a corrected day is handed to that day's own run. So a run paced across 00:00
   * never goes on beside the run a take of the new day starts.
   */
  private async issueDay(
    label: GlogLabel,
    day: number,
    which: "today" | "tomorrow",
    dayCorrected: boolean,
  ) {
    const key = `${label}:${day}`;
    let stored = 0;
    let paused = false;
    for (;;) {
      // A day before the server's today is worth nothing (its tokens are pruned at the next take).
      if (day < this.today()) return;
      const state = await this.dayRow(label, day);
      if (state?.done === 1) return;
      const issued = state?.issued ?? 0;
      const left = GLOG_TOKENS_PER_DAY[label] - issued;
      if (left <= 0) {
        await this.markDone(label, day);
        return;
      }
      // Spread over minutes, not back to back on the foreground's time (`GLOG_BATCH_GAP_MS`).
      if (stored >= GLOG_UNPACED_BATCHES && !paused) {
        if (!(await this.paceBefore(key))) return;
        // The pause may have crossed 00:00: the day is looked at again before it is asked for.
        paused = true;
        continue;
      }
      paused = false;
      const outcome = await this.issueBatch(label, day, which, Math.min(GLOG_MAX_BATCH, left));
      if (outcome.kind === "issued") {
        stored += 1;
        this.batchStored(key);
      }
      if (outcome.kind === "day") {
        // The server's day, taken once (a second correction is thrown by `issueBatch`), and
        // issued by that day's own run: one issuer per (label, day), never two.
        if (dayCorrected) throw new Error("glog wallet: the key day was corrected twice");
        await this.ensureDay(label, outcome.day, which, true);
        return;
      }
      if (outcome.kind === "done") return;
    }
  }

  /**
   * The pause before a run's next batch: none while a take is waiting for it, and ended by a
   * take that comes to wait. False when the stack is closing.
   */
  private async paceBefore(key: string): Promise<boolean> {
    if ((this.batchWaiters.get(key)?.size ?? 0) > 0) return true;
    return this.deps.pause(GLOG_BATCH_GAP_MS, wake => {
      this.pausedIssuance.set(key, wake);
      return () => {
        if (this.pausedIssuance.get(key) === wake) this.pausedIssuance.delete(key);
      };
    });
  }

  private async markDone(label: GlogLabel, day: number, tx?: Tx): Promise<void> {
    const sql = `INSERT INTO glog_token_days (user_id, label, key_day, issued, done)
                 VALUES (?, ?, ?, 0, 1)
                 ON CONFLICT(user_id, label, key_day) DO UPDATE SET done = 1`;
    const args = [this.deps.userId, label, day];
    if (tx) await tx.execute(sql, args);
    else await this.deps.db.runInTransaction(t => t.execute(sql, args), GLOG_WALLET_TX);
  }

  /**
   * One batch of `day`: the request written down first (or the one already written down sent
   * again), then the answer proved and stored. Answers what the caller does next.
   */
  private async issueBatch(
    label: GlogLabel,
    day: number,
    which: "today" | "tomorrow",
    count: number,
  ): Promise<{ kind: "issued" } | { kind: "done" } | { kind: "day"; day: number }> {
    const held = await this.deps.db.getFresh<PendingRow>(
      `SELECT request, sealed_items FROM glog_token_issue_pending
        WHERE user_id = ? AND label = ? AND key_day = ?`,
      [this.deps.userId, label, day],
    );
    let current = held
      ? await this.reopen(label, day, held)
      : await this.prepare(label, day, count);
    let countCorrected = false;
    for (;;) {
      let answer: unknown;
      try {
        // The SAME request again after a rate limit's own wait (`rateLimit.ts`): nothing was
        // issued, and the request written down stays the one sent. A wait past the bounds is
        // thrown as it came: the request is kept, and the next take resumes from it.
        const request = current.request;
        answer = await honouringRetryAfter(
          GLOG_ISSUE_OP,
          () => this.deps.issue(request),
          this.deps.sleep,
          original => original,
        );
      } catch (err) {
        const r = tokenRefusalOf(err);
        if (r?.code === "GLOG_KEY_DAY") {
          await this.dropPending(label, day);
          // `GLOG_KEY_DAY_IMPLAUSIBLE` (a day not next to ours) is thrown here, by name.
          const corrected = correctedGlogKeyDay(err, which, { nowMs: this.deps.now });
          if (corrected === null || corrected === day) throw err;
          return { kind: "day", day: corrected };
        }
        if (r?.code === "GLOG_COUNT_MISMATCH") {
          const expected = Number(r.details.expected);
          await this.dropPending(label, day);
          if (Number.isInteger(expected) && expected === 0) {
            // The day's fixed amount is already issued to this device (another run, a lost
            // answer whose request was dropped): nothing more of it, ever.
            await this.markDone(label, day);
            return { kind: "done" };
          }
          if (countCorrected || !Number.isInteger(expected) || expected < 1) throw err;
          countCorrected = true;
          current = await this.prepare(label, day, Math.min(expected, GLOG_MAX_BATCH));
          continue;
        }
        // A call that may not have reached the server keeps its request: sent again, the
        // server evaluates the same blinded elements, so the same tokens come back.
        if (tokenCallRetryable(err) || r === null) throw err;
        await this.dropPending(label, day);
        throw err;
      }
      let tokens: GlogToken[];
      try {
        tokens = finishGlogIssue(current.pending, answer as GlogIssueAnswer, this.deps.namespace);
      } catch (err) {
        // A proof that fails, a root this build does not pin, an answer that is not one: the
        // same request would get the same answer. Dropped, and said by name.
        if (err instanceof GlogTokenError) await this.dropPending(label, day);
        throw err;
      }
      await this.store(label, day, which, tokens);
      return { kind: "issued" };
    }
  }

  private async store(
    label: GlogLabel,
    day: number,
    which: "today" | "tomorrow",
    tokens: GlogToken[],
  ): Promise<void> {
    const sealed = await this.deps.sealer.sealMany(
      tokens.map(t => {
        const secret = new Uint8Array(SECRET_BYTES);
        secret.set(t.nonce, 0);
        secret.set(t.output, GLOG_NONCE_BYTES);
        return secret;
      }),
    );
    const at = this.deps.now();
    // Everything awaited off the DB is done above (the proof, the sealing): the transaction
    // below is statements only, a handful whatever the batch's size.
    await this.deps.db.runInTransaction(async tx => {
      // An issuance made because none was held for today waits before its first use,
      // drawn once, at the day's first batch: the batches issued beside the first use move it no
      // further.
      const prior = await tx.get<{ issued: number }>(
        `SELECT issued FROM glog_token_days WHERE user_id = ? AND label = ? AND key_day = ?`,
        [this.deps.userId, label, day],
      );
      const usableAfter =
        which === "today" && (prior?.issued ?? 0) === 0
          ? at + Math.floor(this.deps.random() * GLOG_ON_DEMAND_WAIT_MAX_MS)
          : 0;
      const rows = tokens.map((t, i) => ({ hash: t.tokenHash, sealed: sealed[i] }));
      for (const part of chunks(rows)) {
        await tx.execute(
          `INSERT OR IGNORE INTO glog_token_wallet (token_hash, user_id, label, key_day, sealed, issued_at_ms)
           VALUES ${part.map(() => "(?, ?, ?, ?, ?, ?)").join(", ")}`,
          part.flatMap(r => [r.hash, this.deps.userId, label, day, r.sealed, at]),
        );
      }
      await tx.execute(
        `INSERT INTO glog_token_days (user_id, label, key_day, issued, done, usable_after_ms)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, label, key_day) DO UPDATE SET
           issued = glog_token_days.issued + excluded.issued,
           done = CASE WHEN glog_token_days.issued + excluded.issued >= ? THEN 1 ELSE 0 END,
           usable_after_ms = MAX(glog_token_days.usable_after_ms, excluded.usable_after_ms)`,
        [
          this.deps.userId,
          label,
          day,
          tokens.length,
          tokens.length >= GLOG_TOKENS_PER_DAY[label] ? 1 : 0,
          usableAfter,
          GLOG_TOKENS_PER_DAY[label],
        ],
      );
      await tx.execute(
        `DELETE FROM glog_token_issue_pending WHERE user_id = ? AND label = ? AND key_day = ?`,
        [this.deps.userId, label, day],
      );
      await this.prune(tx);
    }, GLOG_WALLET_TX);
    logger.info("glog_wallet.issued", { label, key_day: day, count: tokens.length, which });
  }

  private async dropPending(label: GlogLabel, day: number): Promise<void> {
    await this.deps.db.runInTransaction(
      tx =>
        tx.execute(
          `DELETE FROM glog_token_issue_pending WHERE user_id = ? AND label = ? AND key_day = ?`,
          [this.deps.userId, label, day],
        ),
      GLOG_WALLET_TX,
    );
  }

  /** Blind a batch and write it down before anything is sent. */
  private async prepare(label: GlogLabel, day: number, count: number) {
    const prepared = prepareGlogIssue(label, day, count, this.deps.namespace);
    const items = new Uint8Array(ITEM_BYTES * prepared.pending.items.length);
    prepared.pending.items.forEach((it, i) => {
      items.set(it.nonce, i * ITEM_BYTES);
      items.set(it.blind, i * ITEM_BYTES + GLOG_NONCE_BYTES);
    });
    const [sealedItems] = await this.deps.sealer.sealMany([items]);
    await this.deps.db.runInTransaction(
      tx =>
        tx.execute(
          `INSERT INTO glog_token_issue_pending (user_id, label, key_day, request, sealed_items, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)`,
          [
            this.deps.userId,
            label,
            day,
            JSON.stringify(prepared.request),
            sealedItems,
            this.deps.now(),
          ],
        ),
      GLOG_WALLET_TX,
    );
    return prepared;
  }

  /** The request written down before it was sent, exactly as it was sent. */
  private async reopen(label: GlogLabel, day: number, row: PendingRow) {
    const request = JSON.parse(row.request) as GlogIssueRequest;
    if (request.label !== label || request.key_day !== day) {
      throw new Error("glog_token_issue_pending: the stored request is not this row's");
    }
    const items = await this.deps.sealer.open(
      row.sealed_items,
      ITEM_BYTES * request.blinded.length,
    );
    const pending: PendingGlogIssue = {
      label,
      keyDay: day,
      namespace: this.deps.namespace,
      items: request.blinded.map((b, i) => {
        const nonce = items.slice(i * ITEM_BYTES, i * ITEM_BYTES + GLOG_NONCE_BYTES);
        return {
          nonce,
          input: glogTokenInput(label, nonce),
          blind: items.slice(i * ITEM_BYTES + GLOG_NONCE_BYTES, (i + 1) * ITEM_BYTES),
          blindedElement: fromBase64(b),
        };
      }),
    };
    return { request, pending };
  }
}

/** `rows` in runs of at most `ROWS_PER_STATEMENT`, one statement each. */
function chunks<T>(rows: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += ROWS_PER_STATEMENT) {
    out.push(rows.slice(i, i + ROWS_PER_STATEMENT));
  }
  return out;
}

/**
 * The wallet's `pause` on a stack's lifetime: its own wait (`InfraLifetime.wait`), so a teardown
 * ends a day's pause at once instead of holding its shutdown for the rest of the day's batches.
 */
export function pauseOnLifetime(lifetime: {
  wait(arm: (done: () => void) => () => void, timeoutMs: number): Promise<void>;
  readonly closing: boolean;
}): GlogTokenWalletDeps["pause"] {
  return async (ms, arm) => {
    await lifetime.wait(arm, ms);
    return !lifetime.closing;
  };
}
