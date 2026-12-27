/**
 * EUR rate store — the USD→EUR factor, fetched once and shared.
 *
 * Balances arrive from every provider denominated in USD, so showing them in
 * euros needs exactly one number. It lives in an app-wide store (it used to be
 * `useState(0.92)` inside `useWalletFlow`, one copy per mounted instance, which
 * could disagree).
 *
 * The number comes from OUR server (`fx.rate`, serverless/fx-rate: the ECB daily
 * reference rates, cached per namespace for six hours), never from a third party
 * on the device. The previous source, CoinGecko through the shared
 * ANyONe exit IP, answered a permanent 429 once every device shared one keyless
 * quota, and every user who had chosen EUR was shown dollars. The server hits the
 * ECB about four times a day for the whole namespace.
 *
 * Only display uses the rate (`resolve()` in utils/currency.ts); no amount, quote
 * or payment is derived from it.
 *
 * An unknown rate is never replaced by a guess. Callers render honest USD and the
 * place where the currency is chosen says "EUR rate unavailable"
 * (`useEurRateUnavailable`); the failure is logged with the server's code, and
 * `ensure()` asks again after a cool-down. A stored rate older than 72 h is
 * discarded: the ECB publishes on working days, so a weekend or a holiday leaves
 * the newest figure up to about three days old, and a number older than that is
 * not a euro balance.
 */

import { useEffect, useSyncExternalStore } from "react";
import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";
import { fetchEurRate } from "@/features/wallet/rpc/walletRpc";
import { RpcError } from "@/infrastructure/sync/types";
import { logger } from "@/infrastructure/logger";

const STORAGE_KEY = "@anchat:eur-rate:v1";

/**
 * How old a rate may be (from when the SERVER fetched it) and still be shown as
 * fact: 72 h covers the longest gap between ECB publications (a long weekend or
 * a holiday). Beyond it the rate is discarded rather than displayed.
 */
export const MAX_AGE_MS = 72 * 60 * 60 * 1000;

/**
 * A rate fetched by the server less than this long ago is not asked for again:
 * the server caches the ECB file for six hours, so asking sooner can only return
 * the same figure. Older and still inside MAX_AGE_MS it is shown and refreshed
 * behind the user's back.
 */
const STORED_FRESH_MS = 6 * 60 * 60 * 1000;

/** After a failed ask nothing asks again for this long. */
const FAILURE_COOLDOWN_MS = 60 * 1000;

/** The server answered, but not with a rate this build can use. */
class EurRateShapeError extends Error {
  constructor(why: string) {
    super(`unexpected fx.rate answer: ${why}`);
    this.name = "EurRateShapeError";
  }
}

let rate: number | null = null;
/** When the server fetched `rate` (ms); null while there is no rate. */
let rateAt: number | null = null;
/**
 * True after an ask failed and no rate is held. Not the same fact as "not asked
 * yet": the first is shown to the user as a note, the second is a moment's wait.
 */
let unavailable = false;
/** No fetch before this instant: the cool-down after a failure. */
let retryNotBefore = 0;
let inFlight: Promise<void> | null = null;
const listeners = new Set<() => void>();

/**
 * Hydrate at module load, the same way `currencyStore` next door hydrates the
 * user's chosen currency, so a restart does not paint dollars to a user who chose
 * euros while the network answers.
 */
phoneStorage
  .getItem(STORAGE_KEY)
  .then(raw => {
    if (!raw || rate !== null) return; // a live fetch already won the race
    const stored = JSON.parse(raw) as { rate?: unknown; at?: unknown };
    if (typeof stored.rate !== "number" || typeof stored.at !== "number") return;
    if (!Number.isFinite(stored.rate) || stored.rate <= 0) return;
    if (Date.now() - stored.at > MAX_AGE_MS) return;
    rate = stored.rate;
    rateAt = stored.at;
    emit();
  })
  .catch(error => {
    logger.warn("wallet.eur_rate_hydrate_failed", { error: String(error) });
  });

function emit() {
  listeners.forEach(l => l());
}

async function ask(): Promise<void> {
  const answer = await fetchEurRate();
  // Validate rather than coalesce: a shape we do not recognise is a broken
  // server, and that has to be loud.
  const usdToEur = answer?.usd_to_eur;
  const fetchedAtSec = answer?.fetched_at;
  if (typeof usdToEur !== "number" || !Number.isFinite(usdToEur) || usdToEur <= 0) {
    throw new EurRateShapeError("usd_to_eur is not a positive number");
  }
  if (typeof fetchedAtSec !== "number" || !Number.isFinite(fetchedAtSec)) {
    throw new EurRateShapeError("fetched_at is not a number");
  }
  const at = fetchedAtSec * 1000;
  if (Date.now() - at > MAX_AGE_MS) {
    throw new EurRateShapeError("the rate is older than the display window");
  }
  rate = usdToEur;
  rateAt = at;
  unavailable = false;
  emit();
  // Persist AFTER emitting: the screen must not wait on a disk write, and a
  // failed write costs the next launch its instant paint, nothing more.
  phoneStorage.setItem(STORAGE_KEY, JSON.stringify({ rate, at })).catch(error => {
    logger.warn("wallet.eur_rate_persist_failed", { error: String(error) });
  });
}

const eurRateStore = {
  getState: (): number | null => rate,
  isUnavailable: (): boolean => unavailable,

  /** Fetch once. Concurrent callers share the in-flight request; a failure is retried after the cool-down. */
  ensure: (): void => {
    if (inFlight) return;
    if (rate !== null && rateAt !== null) {
      // Past the display window a held rate is no longer a fact: drop it before asking.
      if (Date.now() - rateAt > MAX_AGE_MS) {
        rate = null;
        rateAt = null;
        emit();
      } else if (Date.now() - rateAt < STORED_FRESH_MS) {
        return;
      }
    }
    if (Date.now() < retryNotBefore) return;
    inFlight = ask()
      .catch(error => {
        retryNotBefore = Date.now() + FAILURE_COOLDOWN_MS;
        // An older held rate stays on screen while a refresh fails; with none, the
        // wallet shows USD and the note appears where the currency is chosen.
        if (rate === null && !unavailable) {
          unavailable = true;
          emit();
        }
        if (error instanceof RpcError) {
          // The server names the upstream fault in its code (UPSTREAM_RATE_LIMITED,
          // UPSTREAM_STATUS, UPSTREAM_BAD_SHAPE, UPSTREAM_NO_ANSWER) or the gateway
          // refused the call (TIER_GATE, AUTH_*, INVOKE_FAILED ...): all named.
          logger.warn("wallet.eur_rate_unavailable", {
            reason: error.code,
            retryable: error.retryable,
          });
          return;
        }
        // Not an answer from the server: either its answer was not a rate this build
        // reads, or the request never left the device.
        const reason = error instanceof EurRateShapeError ? "bad_response" : "transport";
        logger.warn("wallet.eur_rate_unavailable", { reason, error: String(error) });
      })
      .finally(() => {
        inFlight = null;
      });
  },

  subscribe: (cb: () => void) => {
    listeners.add(cb);
    return () => {
      listeners.delete(cb);
    };
  },
};

/** Ask for the rate outside a component (the hook's effect calls the same). */
export const ensureEurRate = eurRateStore.ensure;
/** The held rate outside a component; null while unknown. */
export const getEurRate = eurRateStore.getState;
/** Whether the rate is unknown because asking failed, outside a component. */
export const isEurRateUnavailable = eurRateStore.isUnavailable;

export function useEurRate(): number | null {
  useEffect(() => {
    eurRateStore.ensure();
  }, []);
  return useSyncExternalStore(eurRateStore.subscribe, eurRateStore.getState, eurRateStore.getState);
}

/**
 * True when the rate is unknown because asking failed (not merely not answered
 * yet): the place where the currency is chosen says "EUR rate unavailable".
 */
export function useEurRateUnavailable(): boolean {
  return useSyncExternalStore(
    eurRateStore.subscribe,
    eurRateStore.isUnavailable,
    eurRateStore.isUnavailable,
  );
}
