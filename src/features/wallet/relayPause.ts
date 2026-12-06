/**
 * The wallet's relay budget, as the server answers it.
 *
 * The wallet's proxies relay under the namespace's paid keys, one budget per
 * key and account (oramahost/relaybudget.go): Helius (rpc-solana,
 * rpc-solana-http), Alchemy (rpc-evm, rpc-evm-http), Esplora (rpc-btc-http),
 * and the `prices` endpoint of rpc-solana and rpc-evm (RelayPrices: Jupiter and
 * DexScreener take no key, but every account reaches them from the gateway's one
 * egress, so a cache miss spends a budget of its own).
 * Over it the server answers RATE_LIMITED with `retry_after` (seconds): on the
 * socket as `details.reason = "wallet_relay_budget"`, on a raw door as a 429
 * whose JSON-RPC body carries `error.data.code = "RATE_LIMITED"` and
 * `retry_after`. That is not a failed read and must not be drawn as one: it is
 * a pause with an end, said as "Wallet data paused. Retry in N min".
 *
 * ONE RECORD PER ACCOUNT AND PROVIDER, module-level, because
 * the server's budget is per key AND account (`RelayBudgetRowKey(userID, p)`)
 * and every screen and hook of an account reaches the same key: a pause one
 * screen learned holds every door to that key on every screen of that account,
 * and of no other — a switch to another account does not inherit a budget it
 * never touched. The account is the signed-in one (`authStore.userId`, the
 * session's subject), read when a relay STARTS, so a refusal that arrives after
 * a switch pauses the account that spent it. Every door asks it BEFORE it sends
 * (`assertRelayOpen`): nothing goes to a paused key before its `retry_after`, a
 * user's Retry included — the server would only refuse it again, and charge
 * nothing for it but our socket. The pause ends by its time alone, or with the
 * account's stack (`clearRelayPauses`, in its shutdown).
 *
 * `retry_after` is the server's number and is bounded by a fact: no budget
 * window is longer than a day (`relayRequestsPerDay`, relaybudget.go), so a pause
 * is at most `RELAY_PAUSE_MAX_SEC`; a larger one is clamped and logged as an
 * error (`wallet.relay_pause_over_bound`) — a wrong unit or a budget that never
 * frees must not pause the wallet until a restart.
 *
 * A read that fails while its provider is paused failed for the pause: every
 * door refuses it then, so the hooks name it by asking `relayPausedUntil`, not
 * by reading an error through the wallet SDK's wrappers.
 *
 * Pure apart from the store — tests/specs/wallet-relay-pause.test.ts.
 */
import { useSyncExternalStore } from "react";
import { logger } from "@/infrastructure/logger";
import { RpcError } from "@/infrastructure/sync/types";
import { authStore } from "@/state/stores/authStore";

/** An upstream key a relay budget protects (oh.RelayProvider). */
export type RelayProvider = "helius" | "alchemy" | "esplora" | "prices";

/** The longest pause the server's budget can name: its longest window, a day (relaybudget.go). */
export const RELAY_PAUSE_MAX_SEC = 24 * 60 * 60;

/** The server's reason for a relay over its provider's budget (oh.ReasonWalletRelayBudget). */
export const WALLET_RELAY_BUDGET_REASON = "wallet_relay_budget";

/** A relay this device did not send, or the server refused, because its provider is paused. */
export class WalletRelayPausedError extends Error {
  constructor(
    readonly provider: RelayProvider,
    /** When the pause ends (ms since the epoch). */
    readonly resumeAt: number,
  ) {
    super(`wallet relay to ${provider} paused until ${new Date(resumeAt).toISOString()}`);
    this.name = "WalletRelayPausedError";
  }
}

/** Pauses by account and provider (`pauseKey`). */
const pausedUntil = new Map<string, number>();
/** One timer per pause, at its end: the screens are told it ended, and ask again. */
const endTimers = new Map<string, ReturnType<typeof setTimeout>>();
const listeners = new Set<() => void>();
let version = 0;

function pauseKey(account: string | null, provider: RelayProvider): string {
  return `${account ?? ""}\u0000${provider}`;
}

function changed(): void {
  version++;
  for (const l of listeners) l();
}

/** The account a relay is sent for: the signed-in one (the session's subject), or null. */
export function relayAccountNow(): string | null {
  return authStore.getState().userId;
}

/**
 * The end of the provider's pause for `account` (the signed-in one when not
 * named), or null when it is not paused at `now`.
 */
export function relayPausedUntil(
  provider: RelayProvider,
  now: number,
  account: string | null = relayAccountNow(),
): number | null {
  const until = pausedUntil.get(pauseKey(account, provider));
  return until !== undefined && now < until ? until : null;
}

/**
 * The server refused `account` a relay to `provider` for `retryAfterSec`
 * seconds (bounded by {@link RELAY_PAUSE_MAX_SEC}). A later end replaces an
 * earlier one; an earlier one never shortens a pause.
 */
export function pauseRelay(
  provider: RelayProvider,
  retryAfterSec: number,
  now: number,
  account: string | null = relayAccountNow(),
): number {
  let seconds = retryAfterSec;
  if (seconds > RELAY_PAUSE_MAX_SEC) {
    logger.error("wallet.relay_pause_over_bound", undefined, {
      provider,
      retry_after: retryAfterSec,
      bound: RELAY_PAUSE_MAX_SEC,
    });
    seconds = RELAY_PAUSE_MAX_SEC;
  }
  const key = pauseKey(account, provider);
  const until = now + seconds * 1000;
  const held = pausedUntil.get(key);
  if (held !== undefined && held >= until) return held;
  pausedUntil.set(key, until);
  const timer = endTimers.get(key);
  if (timer !== undefined) clearTimeout(timer);
  endTimers.set(
    key,
    setTimeout(() => {
      endTimers.delete(key);
      changed();
    }, until - now),
  );
  logger.warn("wallet.relay_paused", { provider, retry_after: seconds });
  changed();
  return until;
}

/** Before a relay is sent: throws {@link WalletRelayPausedError} while the provider is paused for `account`. */
export function assertRelayOpen(
  provider: RelayProvider,
  now: number,
  account: string | null = relayAccountNow(),
): void {
  const until = relayPausedUntil(provider, now, account);
  if (until !== null) throw new WalletRelayPausedError(provider, until);
}

/** The account's stack is torn down: its pauses go with it. */
export function clearRelayPauses(account: string | null): void {
  const prefix = `${account ?? ""}\u0000`;
  let removed = false;
  for (const key of [...pausedUntil.keys()]) {
    if (key.startsWith(prefix)) {
      pausedUntil.delete(key);
      const timer = endTimers.get(key);
      if (timer !== undefined) clearTimeout(timer);
      endTimers.delete(key);
      removed = true;
    }
  }
  if (removed) changed();
}

/**
 * The seconds of a socket refusal that is the relay budget's, or null for any
 * other error. `retry_after` must be a whole number of seconds, at least 1: a
 * budget refusal without one is no pause this can keep (it is said as itself).
 */
export function relayRetryAfterOfRpcError(err: unknown): number | null {
  if (!(err instanceof RpcError) || err.code !== "RATE_LIMITED") return null;
  if (err.details?.reason !== WALLET_RELAY_BUDGET_REASON) return null;
  return wholeSeconds(err.details?.retry_after);
}

/**
 * The seconds of a raw door's refusal that is the relay budget's (429, the
 * JSON-RPC body of oh.RawRelayBudgetSpent), or null. A 429 whose body is not
 * that JSON is the gateway's own, not ours.
 */
export function relayRetryAfterOfRawBody(status: number, bodyText: string): number | null {
  if (status !== 429) return null;
  let parsed: { error?: { data?: { code?: unknown; retry_after?: unknown } } } | null;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return null;
  }
  if (parsed?.error?.data?.code !== "RATE_LIMITED") return null;
  return wholeSeconds(parsed.error.data.retry_after);
}

/**
 * One socket relay to `provider`: refused here while paused, and a budget
 * refusal from the server records the pause and is thrown as one.
 */
export async function relayed<T>(provider: RelayProvider, send: () => Promise<T>): Promise<T> {
  const account = relayAccountNow();
  assertRelayOpen(provider, Date.now(), account);
  try {
    return await send();
  } catch (err) {
    const retryAfter = relayRetryAfterOfRpcError(err);
    if (retryAfter === null) throw err;
    throw new WalletRelayPausedError(
      provider,
      pauseRelay(provider, retryAfter, Date.now(), account),
    );
  }
}

/**
 * One raw-door relay to `provider` (a gateway fetch): refused here while
 * paused; a budget refusal records the pause and is thrown as one, so no
 * caller reads a 429 body as an answer.
 */
export async function relayedFetch(
  provider: RelayProvider,
  send: () => Promise<Response>,
): Promise<Response> {
  const account = relayAccountNow();
  assertRelayOpen(provider, Date.now(), account);
  const res = await send();
  if (res.status !== 429) return res;
  const retryAfter = relayRetryAfterOfRawBody(res.status, await res.clone().text());
  if (retryAfter === null) return res;
  throw new WalletRelayPausedError(provider, pauseRelay(provider, retryAfter, Date.now(), account));
}

/** Whole minutes left of a pause, at least 1 while it lasts: what the screen says. */
export function pauseMinutesLeft(resumeAt: number, now: number): number {
  return Math.max(1, Math.ceil((resumeAt - now) / 60_000));
}

function wholeSeconds(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : null;
}

/** Tests only. */
export function resetRelayPauses(): void {
  pausedUntil.clear();
  for (const timer of endTimers.values()) clearTimeout(timer);
  endTimers.clear();
  changed();
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

/**
 * Re-renders the caller when a pause starts, and once more when the pause it
 * would show next ends (nothing asked again when a pause ended);
 * returns a counter to key effects on.
 */
export function useRelayPauseVersion(): number {
  return useSyncExternalStore(
    subscribe,
    () => version,
    () => version,
  );
}
