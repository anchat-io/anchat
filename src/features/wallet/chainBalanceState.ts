/**
 * What the wallet knows about each chain's last balance read.
 *
 * Two facts the hook used to share one silence for — "the read failed" and "there
 * is nothing" — are kept apart here: a chain whose read failed is recorded with
 * WHAT failed, and the screens draw it ("Couldn't refresh" with Retry) instead of a
 * stale or empty list that looks current.
 *
 * It is module-level on purpose. The wallet, chain and token screens each run the
 * balance hook; a per-instance record would let every screen mount ask a failing
 * chain again at once (the retry storm the ticket names) and would show the error
 * on one screen and not the next. It is keyed by chain AND address, so another
 * account's failure never shows under this one.
 *
 * Backoff: a failed chain is not asked again by a refresh TRIGGER (a focus, a
 * debounce, an event) inside the window 15 s, 30 s, 60 s, 120 s (the cap), reset by
 * a success. Nothing is scheduled: the window only makes a trigger that arrives
 * inside it skip the chain. A user's Retry or pull-to-refresh ignores it once.
 *
 * Pure apart from the store — tested in tests/specs/wallet-chain-balance-state.test.ts.
 */
import { useSyncExternalStore } from "react";
import { logger } from "@/infrastructure/logger";

export type BalanceChain = "sol" | "evm" | "base" | "btc";

/**
 * What failed: "balance" is the whole chain's read; "tokens" is only the token
 * list, the native balance having been read (ETH and Base, where the two come
 * from different providers' surfaces). "paused" is no failure: the chain's
 * provider relay budget is spent (relayPause.ts), and nothing — a user's Retry
 * included — asks the chain before `nextAllowedAt`, the server's `retry_after`.
 */
export type BalanceFailureKind = "balance" | "tokens" | "paused";

export interface ChainFailure {
  kind: BalanceFailureKind;
  /** Consecutive failed reads, from 1. */
  attempt: number;
  /** Triggers before this instant skip the chain; a user's retry does not. */
  nextAllowedAt: number;
}

export const BACKOFF_STEPS_MS = [15_000, 30_000, 60_000, 120_000] as const;

/** The wait after the `attempt`-th consecutive failure (1-based); the last step is the cap. */
export function backoffMs(attempt: number): number {
  const i = Math.min(Math.max(attempt, 1), BACKOFF_STEPS_MS.length) - 1;
  return BACKOFF_STEPS_MS[i];
}

const failures = new Map<string, ChainFailure>();
const listeners = new Set<() => void>();
let version = 0;

const keyOf = (chain: BalanceChain, address: string) => `${chain}:${address}`;

function changed(): void {
  version++;
  for (const l of listeners) l();
}

/** Whether a refresh trigger at `now` must skip this chain. */
export function isBackedOff(chain: BalanceChain, address: string, now: number): boolean {
  const f = failures.get(keyOf(chain, address));
  return f !== undefined && now < f.nextAllowedAt;
}

/**
 * Whether a refresh asks this chain now: a trigger skips a chain inside its
 * window; the user's own Retry or pull (`force`) asks regardless, once.
 */
export function shouldAsk(
  chain: BalanceChain,
  address: string,
  now: number,
  force: boolean,
): boolean {
  // A pause is the server's: not even the user's own ask goes before it ends.
  const f = failures.get(keyOf(chain, address));
  if (f?.kind === "paused" && now < f.nextAllowedAt) return false;
  return force || !isBackedOff(chain, address, now);
}

export function failureOf(chain: BalanceChain, address: string): ChainFailure | null {
  return failures.get(keyOf(chain, address)) ?? null;
}

/** A read of the chain failed: count it, open the window, say so once. */
export function recordFailure(
  chain: BalanceChain,
  address: string,
  kind: BalanceFailureKind,
  now: number,
): ChainFailure {
  const attempt = (failures.get(keyOf(chain, address))?.attempt ?? 0) + 1;
  const next_in_ms = backoffMs(attempt);
  const failure: ChainFailure = { kind, attempt, nextAllowedAt: now + next_in_ms };
  failures.set(keyOf(chain, address), failure);
  logger.warn("wallet.chain_backoff", { chain, attempt, next_in_ms });
  changed();
  return failure;
}

/**
 * The chain's provider relay budget is spent until `resumeAt`: not counted as a
 * failed read (the backoff's attempts stay as they were), and the chain is not
 * asked before then.
 */
export function recordPaused(chain: BalanceChain, address: string, resumeAt: number): ChainFailure {
  const attempt = failures.get(keyOf(chain, address))?.attempt ?? 0;
  const pause: ChainFailure = { kind: "paused", attempt, nextAllowedAt: resumeAt };
  failures.set(keyOf(chain, address), pause);
  changed();
  return pause;
}

/** A complete read, or a chain that is locked and so not read at all: nothing is wrong to show. */
export function clearFailure(chain: BalanceChain, address: string): void {
  if (failures.delete(keyOf(chain, address))) changed();
}

/**
 * A chain stops being asked (the tier locks it, the server refused it) or starts to
 * be again (an upgrade opens it): what it failed with before belongs to a different
 * question. Every address of the chain is cleared, so an unlock never meets a stale
 * error or a backoff window left by a read made while it was still locked.
 */
export function clearChainFailures(chain: BalanceChain): void {
  let any = false;
  for (const k of [...failures.keys()]) {
    if (k.startsWith(`${chain}:`)) {
      failures.delete(k);
      any = true;
    }
  }
  if (any) changed();
}

/**
 * The Retry button's busy rule: a tap while the previous one still runs does
 * nothing; `onBusy` says when the work starts and ends.
 */
export function createRetryGate(
  onBusy: (busy: boolean) => void,
): (run: () => Promise<void>) => Promise<void> {
  let busy = false;
  return async run => {
    if (busy) return;
    busy = true;
    onBusy(true);
    try {
      await run();
    } finally {
      busy = false;
      onBusy(false);
    }
  };
}

/** Tests only. */
export function resetChainBalanceState(): void {
  failures.clear();
  changed();
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

/** Re-renders the caller when any chain's failure changes; returns a counter to key memos on. */
export function useChainFailureVersion(): number {
  return useSyncExternalStore(
    subscribe,
    () => version,
    () => version,
  );
}
