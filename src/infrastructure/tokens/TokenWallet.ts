/**
 * The account's blind tokens, of every purpose, on this device: INTRO tokens pay
 * for a first deposit through a stranger's intro door (C3's first contact),
 * LOOKUP tokens for one private directory lookup (`privateLookup`,
 * `DirectoryPublisher`), VERIFY tokens for one background
 * @handle confirmation (`verifyHandle`), LINK tokens for a device
 * link's relay. A verify token is issued under the LOOKUP root (its input,
 * info and pin are the lookup ones, `tokenRootPurpose`), so it spends as a
 * lookup token; its rows, its day and its budget are its own, and only
 * `verifyHandle` takes it, so the checks a screen runs never spend the searches.
 *
 * ISSUANCE (`intro.issue { purpose, key_epoch, blinded }`, account plane). INTRO
 * (FREE 20, PREMIUM and VIP 60, `oh.IntroTokensPerDay`), LOOKUP (25)
 * and VERIFY (30, every tier alike) are PER DEVICE: each
 * device its own figure a UTC day, a device linked during the day included, the
 * account capped at that × the device limit over all its devices' issuance of the
 * day (removed devices included). LINK (5) is the ACCOUNT's day, SHARED among its
 * active devices: each device is issued its own share (ceil(budget / active roster
 * devices), the account's total capped). Either way a device is issued, keyed per
 * device, one batch of exactly what is left of its figure. The server states it
 * (`expected`); the device does not compute it. The server proves the batch under the
 * purpose's pinned root tweaked by the month (RFC 9497 POPRF, `introToken.ts`), and
 * answers the SAME request again with the answer it first gave (a client write keyed
 * by the request's digest). So:
 *
 * - the request and its items (nonces and blinds, sealed) are written BEFORE it
 *   is sent (`token_issue_pending`), and a refill that finds one sends exactly
 *   that request again: a lost answer never loses the day's tokens;
 * - the count asked first is the tier's whole per-device day (`TOKEN_DAILY_BUDGET`,
 *   a guess: right for a per-device purpose under the account's cap, and for a
 *   link day on an account's only device); the AUTHORITY is the server's
 *   `expected` (`INTRO_COUNT_MISMATCH` reason `count`), what is left of this
 *   device's figure — the account's cap reached, a shared link day, a stale
 *   tier — and the batch is asked again at exactly that count, once; and
 *   "nothing left today" (reason `issued_today`, `retry_after`, and `spent`:
 *   this device's day or the account's) is remembered so nothing is asked again
 *   before it, with which bound was spent (`token_wallet_state.spent`, local
 *   migration 0329): the exhausted error carries it, and the search says the
 *   device's day and the account's apart (SRCH-008 / SRCH-009); a bound the
 *   server did not name is `null`, never either one (SRCH-010);
 * - the month is the server clock's; a server that names another
 *   (`INTRO_EPOCH_MISMATCH { current }`) is taken at its word once, and only for
 *   the device's own month or one next to it (`correctedIntroKeyEpoch`,
 *   `INTRO_EPOCH_IMPLAUSIBLE` otherwise);
 * - no token exists unless the whole batch's proof holds under the pinned root
 *   and the month's info (`finishIntroIssue`); a proof that fails, or an answer
 *   under a root this build does not pin, is said by name and the request is
 *   dropped (sent again it would get the same answer).
 *
 * WHEN (the refill policy). Once per UTC day per purpose, the whole of what is
 * left of this device's day, whatever the wallet still holds: at go-live (`refillAll`) and,
 * failing that, at the first `take` of a new day. NOT "when it falls below a
 * mark": issuance is one of the few acts the server sees under the account's
 * name (account, purpose, count, day), and a refill that followed
 * use would publish how much the account searches and contacts strangers. A
 * constant daily batch says nothing about use. What is not spent expires with
 * its key month (the server takes the current and the previous month only):
 * tokens of an older month are pruned, so the wallet holds at most two months.
 *
 * HANDING OUT. `take` deletes the token's row in the transaction that reads it:
 * a token is handed out exactly once, and a redemption that failed, was refused
 * or never happened is never offered again (two redemptions of one token would
 * link them). The oldest month first, so tokens are spent before they expire.
 * `refused` names a server's refusal of a token in the log; it is never
 * reused either way.
 *
 * AT REST. `t` and `y` redeem a token, so they are sealed under the account's
 * wrap key (`sealTokenSecret`), as every other secret; a row holds the purpose,
 * the month, when it was issued and the server's spend key (`token_hash`).
 */
import {
  correctedIntroKeyEpoch,
  currentIntroKeyEpoch,
  finishIntroIssue,
  INTRO_TOKEN_NONCE_BYTES,
  IntroTokenError,
  type IntroToken,
  type PendingIntroIssue,
  prepareTokenIssue,
  TOKEN_PURPOSES,
  tokenInput,
  type TokenPurpose,
  VOPRF_OUTPUT_BYTES,
} from "@/data/crypto/v2/introToken";
import { sha256 } from "@/data/crypto/core";
import { fromBase64, toHex } from "@/data/crypto/utils/encoding";
import { getWrapKey, openTokenSecret, sealTokenSecret } from "@/data/crypto/v2/secretStore";
import type { Tier } from "@/features/subscription/types";
import type { SqlArg, Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";

/**
 * The day's budget per purpose and tier, ONE DEVICE's for intro (per device),
 * lookup and verify (per device), the
 * ACCOUNT's for link (five device links a day per account, any tier;
 * `oh.LinkTokensPerDay`). A link token is issued in the daily batch like the
 * others, never at the moment a link starts: an issuance followed a second later
 * by a relay `open` would tie the rendezvous to the account, which is what the
 * blind token is for.
 */
export const TOKEN_DAILY_BUDGET: Record<TokenPurpose, Record<Tier, number>> = {
  // Per DEVICE: `oh.IntroTokensPerDayFree`, `oh.IntroTokensPerDayPaid`.
  intro: { FREE: 20, PREMIUM: 60, VIP: 60 },
  // Per DEVICE: `oh.LookupTokensPerDevicePerDay`, `oh.VerifyTokensPerDevicePerDay`.
  lookup: { FREE: 25, PREMIUM: 25, VIP: 25 },
  verify: { FREE: 30, PREMIUM: 30, VIP: 30 },
  link: { FREE: 5, PREMIUM: 5, VIP: 5 },
};

const EXHAUSTED_CODE = {
  intro: "INTRO_TOKENS_EXHAUSTED",
  lookup: "LOOKUP_TOKENS_EXHAUSTED",
  verify: "VERIFY_TOKENS_EXHAUSTED",
  link: "LINK_TOKENS_EXHAUSTED",
} as const satisfies Record<TokenPurpose, string>;

const DAY_MS = 86_400_000;
const SECRET_BYTES = INTRO_TOKEN_NONCE_BYTES + VOPRF_OUTPUT_BYTES;
const ITEM_BYTES = INTRO_TOKEN_NONCE_BYTES + 32;

/**
 * The bound a refused day hit, as `intro.issue` names it (`spent`): this device's
 * own figure for the UTC day, or the account's (its cap over every device's
 * issuance of the day, removed devices included; a shared link day's total).
 */
export type SpentBound = "device" | "account";

/** `spent` as the server sent it: one of the two bounds, or null when it named neither. */
export function spentBoundOf(value: unknown): SpentBound | null {
  return value === "device" || value === "account" ? value : null;
}

/**
 * No token of `purpose` is left, and none can be issued before `nextIssueAtMs`
 * (null: not known). `spent` is the bound the server refused the day on, null
 * when it is not known (the day's batch was issued and used up, or the server
 * did not name it): never read as either bound.
 */
export class TokensExhaustedError extends Error {
  readonly code: (typeof EXHAUSTED_CODE)[TokenPurpose];
  readonly purpose: TokenPurpose;
  readonly nextIssueAtMs: number | null;
  readonly spent: SpentBound | null;
  constructor(purpose: TokenPurpose, nextIssueAtMs: number | null, spent: SpentBound | null) {
    const code = EXHAUSTED_CODE[purpose];
    super(code);
    this.name = "TokensExhaustedError";
    this.code = code;
    this.purpose = purpose;
    this.nextIssueAtMs = nextIssueAtMs;
    this.spent = spent;
  }
}

export type RefillOutcome =
  /** A batch was issued and stored. */
  | { kind: "issued"; count: number }
  /** Today's batch of this purpose was already issued to this device. */
  | { kind: "issued-today" }
  /** What this device may take today is spent (its own day, or the account's; null: not named); ask again after. */
  | { kind: "spent-today"; nextIssueAtMs: number; spent: SpentBound | null };

/** The wallet as its consumers see it (C3's first contact, the private directory). */
export interface TokenWallet {
  /**
   * Hand out one unspent token of `purpose`, exactly once. Issues today's batch
   * first when it was not issued yet. Throws `TokensExhaustedError` when none is
   * left, `IntroTokenError` (a proof or a pin) or the transport's error when the
   * issuance it needed failed and nothing is held.
   */
  take(purpose: TokenPurpose): Promise<IntroToken>;
  /** Name a server's refusal of a token this wallet handed out (`INTRO_TOKEN_SPENT`, `LOOKUP_TOKEN_INVALID`, …). */
  refused(token: IntroToken, code: string): void;
  /** Issue today's batch of `purpose` if it is due (a pending request first). */
  refill(purpose: TokenPurpose): Promise<RefillOutcome>;
  /** Every purpose's `refill`, for go-live. Each failure is logged by purpose; none stops the others. */
  refillAll(): Promise<void>;
  /** Unspent tokens of `purpose` held now, of a month the server still takes. */
  count(purpose: TokenPurpose): Promise<number>;
}

/** What the wallet seals with: the account's wrap key, through `secretStore`. */
export interface TokenSealer {
  seal(bytes: Uint8Array): Promise<string>;
  open(sealed: string, expectedLength: number): Promise<Uint8Array>;
}

export interface TokenWalletDeps {
  userId: string;
  /** The network-qualified namespace (`ENV.NAMESPACE_ID`, `<network>/<namespace>`) its pins are read by. */
  namespace: string;
  /** `intro.issue` on the account's socket: the answer, or the server's refusal thrown (`RpcError`). */
  issue: (request: {
    purpose: TokenPurpose;
    key_epoch: number;
    blinded: string[];
  }) => Promise<unknown>;
  /** The account's tier, or null when not known (then the paid budget is asked and the server corrects it). */
  tier: () => Promise<Tier | null>;
  sealer: TokenSealer;
  db: {
    getFresh: <T>(sql: string, args?: readonly SqlArg[]) => Promise<T | null>;
    runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
  };
  /** Server time (ms): the day and the key month are the server's. */
  now: () => number;
}

interface PendingRow {
  key_epoch: number;
  day: number;
  request: string;
  sealed_items: string;
}

interface StateRow {
  issued_day: number | null;
  next_issue_at_ms: number | null;
  /** The bound the day was refused on; null when not refused or not named (migration 0329). */
  spent: SpentBound | null;
}

function previousMonth(e: number): number {
  return e % 100 === 1 ? (Math.floor(e / 100) - 1) * 100 + 12 : e - 1;
}

/** A server refusal's code, reason and details, read off whatever the transport threw. */
function refusalOf(
  err: unknown,
): { code: string; reason?: string; details: Record<string, unknown> } | null {
  if (typeof err !== "object" || err === null) return null;
  const code = (err as { code?: unknown }).code;
  if (typeof code !== "string") return null;
  const details = ((err as { details?: unknown }).details ?? {}) as Record<string, unknown>;
  return { code, reason: typeof details.reason === "string" ? details.reason : undefined, details };
}

function retryable(err: unknown): boolean {
  return (err as { retryable?: unknown } | null)?.retryable === true;
}

export class LocalTokenWallet implements TokenWallet {
  private readonly refilling = new Map<TokenPurpose, Promise<RefillOutcome>>();

  constructor(private readonly deps: TokenWalletDeps) {}

  private day(): number {
    return Math.floor(this.deps.now() / DAY_MS);
  }

  private async state(purpose: TokenPurpose): Promise<StateRow> {
    return (
      (await this.deps.db.getFresh<StateRow>(
        `SELECT issued_day, next_issue_at_ms, spent FROM token_wallet_state WHERE user_id = ? AND purpose = ?`,
        [this.deps.userId, purpose],
      )) ?? { issued_day: null, next_issue_at_ms: null, spent: null }
    );
  }

  private async writeState(tx: Tx, purpose: TokenPurpose, s: StateRow): Promise<void> {
    await tx.execute(
      `INSERT INTO token_wallet_state (user_id, purpose, issued_day, next_issue_at_ms, spent)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id, purpose) DO UPDATE SET
         issued_day = excluded.issued_day, next_issue_at_ms = excluded.next_issue_at_ms,
         spent = excluded.spent`,
      [this.deps.userId, purpose, s.issued_day, s.next_issue_at_ms, s.spent],
    );
  }

  /** Tokens of a month the server no longer takes are worth nothing: gone. */
  private async prune(tx: Tx): Promise<void> {
    const oldest = previousMonth(currentIntroKeyEpoch(this.deps.now()));
    await tx.execute(`DELETE FROM token_wallet WHERE user_id = ? AND key_epoch < ?`, [
      this.deps.userId,
      oldest,
    ]);
  }

  async count(purpose: TokenPurpose): Promise<number> {
    const oldest = previousMonth(currentIntroKeyEpoch(this.deps.now()));
    const row = await this.deps.db.getFresh<{ n: number }>(
      `SELECT COUNT(*) AS n FROM token_wallet WHERE user_id = ? AND purpose = ? AND key_epoch >= ?`,
      [this.deps.userId, purpose, oldest],
    );
    return row?.n ?? 0;
  }

  refill(purpose: TokenPurpose): Promise<RefillOutcome> {
    const running = this.refilling.get(purpose);
    if (running) return running;
    const run = this.refillOnce(purpose).finally(() => this.refilling.delete(purpose));
    this.refilling.set(purpose, run);
    return run;
  }

  async refillAll(): Promise<void> {
    for (const purpose of TOKEN_PURPOSES) {
      try {
        await this.refill(purpose);
      } catch (err) {
        logger.warn("token_wallet.refill_failed", {
          purpose,
          code: refusalOf(err)?.code ?? null,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  private async refillOnce(purpose: TokenPurpose): Promise<RefillOutcome> {
    const state = await this.state(purpose);
    const now = this.deps.now();
    if (state.next_issue_at_ms !== null && state.next_issue_at_ms > now) {
      return { kind: "spent-today", nextIssueAtMs: state.next_issue_at_ms, spent: state.spent };
    }
    const pending = await this.deps.db.getFresh<PendingRow>(
      `SELECT key_epoch, day, request, sealed_items FROM token_issue_pending WHERE user_id = ? AND purpose = ?`,
      [this.deps.userId, purpose],
    );
    if (!pending && state.issued_day === this.day()) return { kind: "issued-today" };

    let current: {
      request: { purpose: TokenPurpose; key_epoch: number; blinded: string[] };
      pending: PendingIntroIssue;
    };
    if (pending) {
      current = await this.reopenPending(purpose, pending);
    } else {
      const tier = await this.deps.tier();
      const count = TOKEN_DAILY_BUDGET[purpose][tier ?? "VIP"];
      current = await this.preparePersisted(purpose, currentIntroKeyEpoch(now), count);
    }
    // At most one correction of the count (what is left of this device's day, as the server
    // states it) and one of the month per refill: the server's own figures,
    // each taken once, never a loop.
    let countCorrected = false;
    let monthCorrected = false;
    for (;;) {
      let answer: unknown;
      try {
        answer = await this.deps.issue(current.request);
      } catch (err) {
        const r = refusalOf(err);
        if (r?.code === "INTRO_COUNT_MISMATCH" && r.reason === "issued_today") {
          const after = Number(r.details.retry_after);
          const nextIssueAtMs =
            Number.isFinite(after) && after > 0 ? now + after * 1000 : (this.day() + 1) * DAY_MS;
          // Which bound is spent: this device's own day or the account's. Two
          // facts, kept with the day; a server that does not say is null, never
          // one of them.
          const spent = spentBoundOf(r.details.spent);
          logger.info("token_wallet.spent_today", {
            purpose,
            spent,
            next_issue_at_ms: nextIssueAtMs,
          });
          await this.deps.db.runInTransaction(async tx => {
            await this.dropPending(tx, purpose);
            await this.writeState(tx, purpose, {
              issued_day: this.day(),
              next_issue_at_ms: nextIssueAtMs,
              spent,
            });
          });
          return { kind: "spent-today", nextIssueAtMs, spent };
        }
        if (!countCorrected && r?.code === "INTRO_COUNT_MISMATCH" && r.reason === "count") {
          const expected = Number(r.details.expected);
          if (!Number.isInteger(expected) || expected < 1) throw err;
          countCorrected = true;
          await this.deps.db.runInTransaction(tx => this.dropPending(tx, purpose));
          current = await this.preparePersisted(purpose, current.request.key_epoch, expected);
          continue;
        }
        if (!monthCorrected && r?.code === "INTRO_EPOCH_MISMATCH") {
          monthCorrected = true;
          await this.deps.db.runInTransaction(tx => this.dropPending(tx, purpose));
          // A month that is not this device's server-clock month or one next to it
          // is refused here by name (INTRO_EPOCH_IMPLAUSIBLE), before a request.
          const month = correctedIntroKeyEpoch(err, this.deps.now());
          if (month === null) throw err;
          current = await this.preparePersisted(purpose, month, current.pending.items.length);
          continue;
        }
        // A call that may not have reached the server, or a refusal that may pass
        // (`NAMESPACE_MISCONFIGURED`): the request stays, and the next refill sends
        // it again — the server answers it with what it first gave.
        if (retryable(err) || r === null) throw err;
        await this.deps.db.runInTransaction(tx => this.dropPending(tx, purpose));
        throw err;
      }
      let tokens: IntroToken[];
      try {
        tokens = finishIntroIssue(current.pending, answer as never, this.deps.namespace);
      } catch (err) {
        // A proof that fails (another key) or an answer that is not one: the same
        // request would get the same answer. Dropped, and said by name.
        if (err instanceof IntroTokenError) {
          await this.deps.db.runInTransaction(tx => this.dropPending(tx, purpose));
        }
        throw err;
      }
      const sealed = await Promise.all(
        tokens.map(t => {
          const secret = new Uint8Array(SECRET_BYTES);
          secret.set(t.nonce, 0);
          secret.set(t.output, INTRO_TOKEN_NONCE_BYTES);
          return this.deps.sealer.seal(secret);
        }),
      );
      const issuedAt = this.deps.now();
      await this.deps.db.runInTransaction(async tx => {
        for (const [i, t] of tokens.entries()) {
          await tx.execute(
            `INSERT OR IGNORE INTO token_wallet (token_hash, user_id, purpose, key_epoch, sealed, issued_at_ms)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [t.tokenHash, this.deps.userId, purpose, t.keyEpoch, sealed[i], issuedAt],
          );
        }
        await this.dropPending(tx, purpose);
        await this.writeState(tx, purpose, {
          issued_day: this.day(),
          next_issue_at_ms: null,
          spent: null,
        });
        await this.prune(tx);
      });
      logger.info("token_wallet.issued", { purpose, count: tokens.length });
      return { kind: "issued", count: tokens.length };
    }
  }

  private async dropPending(tx: Tx, purpose: TokenPurpose): Promise<void> {
    await tx.execute(`DELETE FROM token_issue_pending WHERE user_id = ? AND purpose = ?`, [
      this.deps.userId,
      purpose,
    ]);
  }

  /** Blind a batch and write it down before anything is sent. */
  private async preparePersisted(purpose: TokenPurpose, keyEpoch: number, count: number) {
    const prepared = prepareTokenIssue(purpose, keyEpoch, count, this.deps.namespace);
    const items = new Uint8Array(ITEM_BYTES * prepared.pending.items.length);
    prepared.pending.items.forEach((it, i) => {
      items.set(it.nonce, i * ITEM_BYTES);
      items.set(it.blind, i * ITEM_BYTES + INTRO_TOKEN_NONCE_BYTES);
    });
    const sealedItems = await this.deps.sealer.seal(items);
    await this.deps.db.runInTransaction(tx =>
      tx.execute(
        `INSERT INTO token_issue_pending (user_id, purpose, key_epoch, day, request, sealed_items, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          this.deps.userId,
          purpose,
          keyEpoch,
          this.day(),
          JSON.stringify(prepared.request),
          sealedItems,
          this.deps.now(),
        ],
      ),
    );
    return prepared;
  }

  /** The request written down before it was sent, exactly as it was sent. */
  private async reopenPending(purpose: TokenPurpose, row: PendingRow) {
    const request = JSON.parse(row.request) as {
      purpose: TokenPurpose;
      key_epoch: number;
      blinded: string[];
    };
    if (request.purpose !== purpose || request.key_epoch !== row.key_epoch) {
      throw new Error("token_issue_pending: the stored request is not this row's");
    }
    const items = await this.deps.sealer.open(
      row.sealed_items,
      ITEM_BYTES * request.blinded.length,
    );
    const pendingItems = request.blinded.map((b, i) => {
      const nonce = items.slice(i * ITEM_BYTES, i * ITEM_BYTES + INTRO_TOKEN_NONCE_BYTES);
      const blind = items.slice(i * ITEM_BYTES + INTRO_TOKEN_NONCE_BYTES, (i + 1) * ITEM_BYTES);
      const input = tokenInput(purpose, row.key_epoch, nonce);
      return { nonce, input, blind, blindedElement: fromBase64(b) };
    });
    const pending: PendingIntroIssue = {
      purpose,
      keyEpoch: row.key_epoch,
      namespace: this.deps.namespace,
      items: pendingItems,
    };
    return { request, pending };
  }

  async take(purpose: TokenPurpose): Promise<IntroToken> {
    const state = await this.state(purpose);
    if (state.issued_day !== this.day()) {
      try {
        await this.refill(purpose);
      } catch (err) {
        // Tokens still held are spent as they are; the failure is said, and an
        // empty wallet throws it below as the reason none was handed out.
        logger.warn("token_wallet.refill_failed", {
          purpose,
          code: refusalOf(err)?.code ?? null,
          err: err instanceof Error ? err.message : String(err),
        });
        if ((await this.count(purpose)) === 0) throw err;
      }
    }
    const row = await this.deps.db.runInTransaction(async tx => {
      await this.prune(tx);
      const r = await tx.get<{ token_hash: string; key_epoch: number; sealed: string }>(
        `SELECT token_hash, key_epoch, sealed FROM token_wallet
          WHERE user_id = ? AND purpose = ?
          ORDER BY key_epoch ASC, issued_at_ms ASC, token_hash ASC LIMIT 1`,
        [this.deps.userId, purpose],
      );
      if (r) {
        await tx.execute(`DELETE FROM token_wallet WHERE token_hash = ?`, [r.token_hash]);
      }
      return r;
    });
    if (!row) {
      const after = await this.state(purpose);
      const next =
        after.next_issue_at_ms ??
        (after.issued_day === this.day() ? (this.day() + 1) * DAY_MS : null);
      throw new TokensExhaustedError(purpose, next, after.spent);
    }
    const secret = await this.deps.sealer.open(row.sealed, SECRET_BYTES);
    const nonce = secret.slice(0, INTRO_TOKEN_NONCE_BYTES);
    const input = tokenInput(purpose, row.key_epoch, nonce);
    const tokenHash = toHex(sha256(input));
    if (tokenHash !== row.token_hash) {
      throw new Error("token_wallet: a sealed token is not the token its row names");
    }
    return {
      purpose,
      keyEpoch: row.key_epoch,
      nonce,
      output: secret.slice(INTRO_TOKEN_NONCE_BYTES),
      tokenHash,
    };
  }

  refused(token: IntroToken, code: string): void {
    logger.warn("token_wallet.refused", {
      purpose: token.purpose,
      key_epoch: token.keyEpoch,
      code,
    });
  }
}

/** A sealer that also seals a whole batch with one read of the wrap key (the group log's 64-token batches). */
export interface TokenBatchSealer extends TokenSealer {
  sealMany(items: readonly Uint8Array[]): Promise<string[]>;
}

/**
 * The account's wrap key as the wallet's sealer: opened for each seal or open (once
 * per batch for `sealMany`) and let go, like every other secret at rest (`secretStore`).
 */
export function wrapKeyTokenSealer(rootId: string): TokenBatchSealer {
  return {
    seal: async bytes => sealTokenSecret(bytes, await getWrapKey(rootId)),
    sealMany: async items => {
      const key = await getWrapKey(rootId);
      return items.map(bytes => sealTokenSecret(bytes, key));
    },
    open: async (sealed, expectedLength) =>
      openTokenSecret(sealed, await getWrapKey(rootId), expectedLength),
  };
}

/** A server refusal's code, reason and details, read off whatever the transport threw (shared by both wallets). */
export const tokenRefusalOf = refusalOf;
/** The transport said the call may pass if sent again (shared by both wallets). */
export const tokenCallRetryable = retryable;
