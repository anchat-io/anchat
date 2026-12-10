/**
 * The device's pool of call caps.
 *
 * A group call's seat ops run on a call-cap socket, never on the account's own:
 * a cap is a pooled, concealed capability (`c1.pool.<random>`, 24 h) the router
 * mints on the device's credential socket in a fixed batch of eight
 * (`call-cap.mint`), and nothing of it names the account to the function that
 * reads it. The pool keeps them in a local table (`call_caps`, migration 0250),
 * never synced.
 *
 * THE RULES, each held here and nowhere else:
 *   - REFILL to eight unused, unconditionally, whenever fewer are held (counting
 *     only caps a join could still take: 13 h left): the mint
 *     is always a batch, so how many a device asks for says nothing of its calls.
 *     A refusal's `retry_after` is honoured: nothing is asked before it. The refill
 *     runs from the door pass ALONE: a mint goes out on the
 *     account's own credential socket, so one started by a take — the moment a cap
 *     is bound to a call — would tie the account to its anonymous seat in time.
 *   - ONE CAP PER CALL: a cap is bound to the first call it is used for
 *     (`used_call_id`) and never used for another. Every op of that call goes on
 *     it, so the server can tie the ops of one call together and nothing more.
 *   - NEVER NEAR A CALL: no refill while a call is ringing or live
 *     on this device, nor within `CALL_CAP_REFILL_QUIET_MS` of a seat op (every op
 *     takes its cap here first, so a take is the op's mark). A mint answered a
 *     second after a join would tie the account to the seat by time. The refill
 *     runs at the next door pass after that.
 *   - A cap with less than 13 h left is never taken for a create or a join (the
 *     bound socket must outlive the call's 12 h sweep; the server refuses it as
 *     `call_cap_expiring`). A decline may ride ANY cap: it binds nothing, and the
 *     pool spends the soonest-expiring one on it — the one a join could not use.
 *
 * TURN CAPS. The same mint answers four TURN caps beside the eight call
 * caps (`t1.pool.<random>`, 24 h): the caps TURN credentials are minted on, so no credential is
 * asked for on the account's own socket. They are written in the mint's transaction
 * (`TurnCapStore`), and a refill is due as well when fewer than `TURN_CAP_LOW` of them can still
 * mint: the batch is the same either way, and every rule above (the door pass alone, never near a
 * call, the `retry_after`) holds for it unchanged.
 *
 * THE TWO HALVES ARE TWO FACTS (review fix 1, b46). The server withholds the TURN half while the
 * device's TURN-cap budget is spent (2 batches a day against the call caps' 3), or when its mint
 * failed: `turn_caps: []` with `turn_caps_withheld {reason, retry_after | retryable}`. The call
 * caps of that answer are stored all the same — they were minted and charged. The TURN half's
 * wait (`turnNotBeforeMs`) is its own: a pool whose call caps are full does not mint a batch for
 * TURN caps before it, and a pool short of call caps mints for them regardless of it.
 *
 * The token is the capability itself: it leaves this table only on the socket
 * that presents it. Logs carry counts, never a cap, a token or a call.
 */

import type { Tx } from "@/infrastructure/db";
import type { RpcClient } from "@/infrastructure/sync/types";
import { logger } from "@/infrastructure/logger";
import {
  CALL_CAP_MINT_OP,
  parseMintedCaps,
  parseMintedTurnHalf,
  retryAfterMs,
  type MintedCallCap,
  type MintedTurnHalf,
} from "@/calling/mesh/groupCallWire";
import { TURN_CAP_LOW, type TurnCapStore } from "@/infrastructure/turn/TurnCapStore";

/** How many unused caps the pool holds at least (the mint's batch, `CallCapBatch`). */
export const CALL_CAP_POOL_SIZE = 8;
/** A cap with less life left is never taken for a create or a join (`CallCapJoinMinSeconds`). */
export const CALL_CAP_JOIN_MIN_MS = 13 * 3600 * 1000;
/** No refill this soon after a seat op. */
export const CALL_CAP_REFILL_QUIET_MS = 2 * 60_000;
/** The calls whose bound cap is held in memory at once (the live call, and one ending). */
const BOUND_CAPS_HELD = 4;
/** With no `retry_after` named, a refused or failed mint waits this long before the next. */
export const CALL_CAP_MINT_BACKOFF_MS = 5 * 60_000;

/**
 * What a cap is taken for: a create and a join bind it (13 h left at least); a
 * decline binds nothing (any life left); `bound` is the cap already bound to the
 * call — the one its seat's add, leave and heartbeat must go on, whatever life
 * it has left — and never a fresh one.
 */
export type CapPurpose = "create" | "join" | "decline" | "bound";

/** A cap as the seat ops present it. */
export interface CallCap {
  capId: string;
  token: string;
  /** Unix ms. */
  expiresAtMs: number;
}

/** No cap the purpose may use is held (the pool is refilled; the op is not sent). */
export class NoCallCapError extends Error {
  readonly code = "NO_CALL_CAP";
  constructor(readonly purpose: CapPurpose) {
    super(`NO_CALL_CAP: no call cap held for a ${purpose}`);
    this.name = "NoCallCapError";
  }
}

export interface CallCapPoolDeps {
  db: {
    runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  };
  /** The device's own socket: the mint is an account-plane op. */
  rpc: Pick<RpcClient, "invoke">;
  /** A call is ringing or live on this device: no refill then. */
  callUnderway: () => Promise<boolean>;
  /** Where the mint's TURN caps are kept, and how many can still mint. */
  turnCaps: Pick<TurnCapStore, "insert" | "usableCount" | "prune">;
  now?: () => number;
}

interface CapRow {
  cap_id: string;
  token: string;
  expires_at: number;
  used_call_id: string | null;
}

const toCap = (r: CapRow): CallCap => ({
  capId: r.cap_id,
  token: r.token,
  expiresAtMs: r.expires_at * 1000,
});

export class CallCapPool {
  private readonly now: () => number;
  /** No mint is asked before this (a refusal's `retry_after`, or the backoff). */
  private mintNotBeforeMs = 0;
  /**
   * No mint is asked FOR TURN CAPS before this: the last answer withheld them (its
   * `retry_after`, or the backoff). A mint the call caps need goes regardless.
   */
  private turnNotBeforeMs = 0;
  private refilling: Promise<void> | null = null;
  /** When the last seat op took its cap; none yet: -Infinity. */
  private lastSeatOpMs = Number.NEGATIVE_INFINITY;
  /**
   * The cap each call's ops go on, as the table bound it: a heartbeat (every 15 s) takes it
   * from here, with no transaction on the database queue the app's writes share. The table
   * stays the record; this is what it said, dropped whenever the binding changes.
   */
  private readonly bound = new Map<string, CallCap>();

  constructor(private readonly deps: CallCapPoolDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** How many unused caps the pool holds that a create or a join could still take (13 h left). */
  async unusedCount(): Promise<number> {
    return this.deps.db.runInTransaction(async tx => this.countUnused(tx));
  }

  /**
   * Bring the pool to eight unused caps when it holds fewer: one mint, a batch.
   * Single flight. Honours a refusal's `retry_after`. Never throws: a pool that
   * could not be refilled is said by name, and the op that needs a cap is the
   * one that fails (`NoCallCapError`).
   */
  refill(): Promise<void> {
    this.refilling ??= this.refillOnce().finally(() => {
      this.refilling = null;
    });
    return this.refilling;
  }

  private async refillOnce(): Promise<void> {
    const now = this.now();
    // MUTATION: no quiet — the foreground door pass mints a second after a group join.
    if (now - this.lastSeatOpMs < CALL_CAP_REFILL_QUIET_MS) {
      logger.info("call.caps.refill_deferred", { why: "seat_op" });
      return;
    }
    let underway: boolean;
    try {
      underway = await this.deps.callUnderway();
    } catch (err) {
      // Not knowing whether a call is on is no licence to mint beside one.
      logger.warn("call.caps.refill_deferred", {
        why: "call_state_unread",
        error: err instanceof Error ? err.name : "unknown",
      });
      return;
    }
    if (underway) {
      logger.info("call.caps.refill_deferred", { why: "call" });
      return;
    }
    const { unused, turnUsable } = await this.deps.db.runInTransaction(async tx => {
      await this.prune(tx, now);
      await this.deps.turnCaps.prune(tx);
      return {
        unused: await this.countUnused(tx),
        turnUsable: await this.deps.turnCaps.usableCount(tx),
      };
    });
    // MUTATION: the TURN caps left out of the condition — a device whose call caps are full
    // spends its last TURN cap and every later call fails `no_turn_cap` until a group call.
    const needCalls = unused < CALL_CAP_POOL_SIZE;
    const needTurn = turnUsable < TURN_CAP_LOW;
    if (!needCalls && !needTurn) return;
    // MUTATION (review fix 1): the TURN half's wait ignored — every door pass mints a batch of
    // call caps the pool does not need, only to be told again that TURN caps are withheld.
    if (!needCalls && now < this.turnNotBeforeMs) {
      logger.info("call.caps.refill_waiting", {
        unused,
        turn_usable: turnUsable,
        why: "turn_withheld",
        wait_ms: this.turnNotBeforeMs - now,
      });
      return;
    }
    if (now < this.mintNotBeforeMs) {
      logger.info("call.caps.refill_waiting", {
        unused,
        turn_usable: turnUsable,
        why: "mint_refused",
        wait_ms: this.mintNotBeforeMs - now,
      });
      return;
    }
    let answer: unknown;
    let caps: MintedCallCap[];
    try {
      answer = await this.deps.rpc.invoke(CALL_CAP_MINT_OP, {});
      caps = parseMintedCaps(answer);
    } catch (err) {
      const wait = retryAfterMs(err);
      // MUTATION: the server's retry_after ignored — a device asks again at once and
      // spends the socket's mint frames (shared with door.mint) for nothing.
      this.mintNotBeforeMs = this.now() + (wait ?? CALL_CAP_MINT_BACKOFF_MS);
      logger.warn("call.caps.mint_refused", {
        unused,
        retry_after_ms: wait,
        error: err instanceof Error ? err.name : "unknown",
      });
      return;
    }
    // The TURN half, read apart: a malformed one is said by name and waits the backoff, and the
    // call caps beside it are kept (they were minted and charged).
    let turn: MintedTurnHalf | null;
    try {
      turn = parseMintedTurnHalf(answer);
    } catch (err) {
      turn = null;
      this.turnNotBeforeMs = this.now() + CALL_CAP_MINT_BACKOFF_MS;
      logger.error(
        "call.caps.turn_half_unreadable",
        err instanceof Error ? err : new Error(String(err)),
      );
    }
    const turnCaps = turn?.kind === "caps" ? turn.caps : [];
    if (turn?.kind === "withheld") {
      const waitMs =
        turn.retryAfterS === null ? CALL_CAP_MINT_BACKOFF_MS : Math.ceil(turn.retryAfterS * 1000);
      this.turnNotBeforeMs = this.now() + waitMs;
      logger.info("call.caps.turn_withheld", { reason: turn.reason, wait_ms: waitMs });
    }
    const mintedAt = Math.floor(this.now() / 1000);
    await this.deps.db.runInTransaction(async tx => {
      for (const c of caps) {
        await tx.execute(
          `INSERT OR IGNORE INTO call_caps (cap_id, resource, token, expires_at, minted_at)
           VALUES (?, ?, ?, ?, ?)`,
          [c.capId, c.resource, c.token, c.expiresAt, mintedAt],
        );
      }
      if (turnCaps.length > 0) await this.deps.turnCaps.insert(tx, turnCaps, mintedAt);
    });
    logger.info("call.caps.minted", {
      minted: caps.length,
      turn_minted: turnCaps.length,
      unused_before: unused,
      turn_usable_before: turnUsable,
    });
  }

  /**
   * The cap `callId`'s ops go on, for `purpose`: the one already bound to the
   * call when it may serve it, else a fresh one, bound to the call in the same
   * transaction. Never refills: the door pass does.
   */
  async take(callId: string, purpose: CapPurpose): Promise<CallCap> {
    const now = this.now();
    // Every seat op takes its cap here first: the refill keeps clear of it.
    this.lastSeatOpMs = now;
    const binds = purpose === "create" || purpose === "join";
    const minLeftS = Math.floor((now + (binds ? CALL_CAP_JOIN_MIN_MS : 0)) / 1000);
    // MUTATION: read from the table every time — each beat queues behind the app's writes.
    const held = this.bound.get(callId);
    if (held && held.expiresAtMs > minLeftS * 1000) return held;
    const cap = await this.deps.db.runInTransaction(async tx => {
      // A cap reserved for a re-bind (`used_at` NULL) is not the seat's until the server
      // answered on it (`promoteReserved`).
      const bound = await tx.get<CapRow>(
        `SELECT cap_id, token, expires_at, used_call_id FROM call_caps
          WHERE used_call_id = ? AND used_at IS NOT NULL AND expires_at > ?
          ORDER BY used_at DESC LIMIT 1`,
        [callId, minLeftS],
      );
      if (bound || purpose === "bound") return bound;
      // A decline spends the cap a join could not use: the soonest to expire. A
      // create or a join, the longest-lived (the socket must outlive the call).
      const fresh = await tx.get<CapRow>(
        `SELECT cap_id, token, expires_at, used_call_id FROM call_caps
          WHERE used_call_id IS NULL AND expires_at > ?
          ORDER BY expires_at ${purpose === "decline" ? "ASC" : "DESC"} LIMIT 1`,
        [minLeftS],
      );
      if (!fresh) return null;
      await tx.execute(`UPDATE call_caps SET used_call_id = ?, used_at = ? WHERE cap_id = ?`, [
        callId,
        Math.floor(now / 1000),
        fresh.cap_id,
      ]);
      return fresh;
    });
    // MUTATION: `void this.refill()` here — a mint on the credential socket the moment a
    // cap is bound links the account to its anonymous seat.
    if (!cap) {
      logger.warn("call.caps.none_held", { purpose });
      throw new NoCallCapError(purpose);
    }
    const taken = toCap(cap);
    this.remember(callId, taken);
    return taken;
  }

  /** `cap` is `callId`'s bound cap now. A few calls at most are held. */
  private remember(callId: string, cap: CallCap): void {
    this.bound.delete(callId);
    this.bound.set(callId, cap);
    while (this.bound.size > BOUND_CAPS_HELD) {
      this.bound.delete(this.bound.keys().next().value as string);
    }
  }

  /** Every call's held cap that is `capId`: the table changed it. */
  private forget(capId: string): void {
    for (const [callId, cap] of this.bound) if (cap.capId === capId) this.bound.delete(callId);
  }

  /**
   * A fresh cap RESERVED for a re-bind of `callId`'s seat: bound to the call, so
   * no other call ever takes it, but not the seat's (`used_at` NULL) until the server answered on
   * it. The same reserved cap is handed to every attempt until one is answered: a re-bind tried
   * on every beat of an outage spends one cap, not one per beat.
   */
  async reservedFor(callId: string): Promise<CallCap> {
    const now = this.now();
    this.lastSeatOpMs = now;
    const minLeftS = Math.floor((now + CALL_CAP_JOIN_MIN_MS) / 1000);
    const cap = await this.deps.db.runInTransaction(async tx => {
      const held = await tx.get<CapRow>(
        `SELECT cap_id, token, expires_at, used_call_id FROM call_caps
          WHERE used_call_id = ? AND used_at IS NULL AND expires_at > ? LIMIT 1`,
        [callId, minLeftS],
      );
      if (held) return held;
      const fresh = await tx.get<CapRow>(
        `SELECT cap_id, token, expires_at, used_call_id FROM call_caps
          WHERE used_call_id IS NULL AND expires_at > ? ORDER BY expires_at DESC LIMIT 1`,
        [minLeftS],
      );
      if (!fresh) return null;
      await tx.execute(`UPDATE call_caps SET used_call_id = ?, used_at = NULL WHERE cap_id = ?`, [
        callId,
        fresh.cap_id,
      ]);
      return fresh;
    });
    if (!cap) {
      logger.warn("call.caps.none_held", { purpose: "rebind" });
      throw new NoCallCapError("join");
    }
    return toCap(cap);
  }

  /**
   * The server answered the re-bind on `capId`: it is the seat's cap from now on, and the one it
   * replaced (`replacedCapId`) is given up for good — in one transaction.
   */
  async promoteReserved(capId: string, replacedCapId: string | null): Promise<void> {
    if (replacedCapId !== null) this.forget(replacedCapId);
    await this.deps.db.runInTransaction(async tx => {
      await tx.execute(`UPDATE call_caps SET used_at = ? WHERE cap_id = ?`, [
        Math.floor(this.now() / 1000),
        capId,
      ]);
      if (replacedCapId !== null && replacedCapId !== capId) {
        await tx.execute(`UPDATE call_caps SET expires_at = 0 WHERE cap_id = ?`, [replacedCapId]);
      }
    });
  }

  /**
   * The cap bound to `callId` is not to be used again (the server refused it as
   * expiring, or it was spent on an op of a call that never was): the next take
   * for the call draws another. It stays bound to that call: never another's.
   */
  async retire(capId: string): Promise<void> {
    this.forget(capId);
    await this.deps.db.runInTransaction(async tx => {
      await tx.execute(`UPDATE call_caps SET expires_at = 0 WHERE cap_id = ?`, [capId]);
    });
  }

  /**
   * The caps that count toward the eight: unused AND with the life a join needs.
   * A cap past that bound still serves a decline until it expires, but it is no cap for a call: an
   * idle device counting it would hold eight it cannot join with.
   * MUTATION: every unexpired cap counted — after 35 h the pool is "full" and joins nothing.
   */
  private async countUnused(tx: Tx): Promise<number> {
    const row = await tx.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM call_caps WHERE used_call_id IS NULL AND expires_at > ?`,
      [Math.floor((this.now() + CALL_CAP_JOIN_MIN_MS) / 1000)],
    );
    return row?.n ?? 0;
  }

  /** Caps that ran out are gone: nothing can be presented on them any more. */
  private async prune(tx: Tx, nowMs: number): Promise<void> {
    await tx.execute(`DELETE FROM call_caps WHERE expires_at <= ?`, [Math.floor(nowMs / 1000)]);
  }
}
