/**
 * Currency store — single source of truth for the USD/EUR preference.
 *
 * Persisted in the phone store and broadcast to every subscriber, so the wallet
 * screens, each detail route, and the tab action menu all read the SAME value.
 * That last one matters: the menu used to keep its own copy fed by an event, and
 * on a restart with EUR persisted it offered "Euro" while EUR was already
 * active — tapping it switched to dollars. Anything that displays or
 * changes the currency subscribes here; nothing mirrors it.
 */

import { useSyncExternalStore } from "react";
import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";
import { logger } from "@/infrastructure/logger";

export type Currency = "usd" | "eur";

const STORAGE_KEY = "@anchat:wallet-currency";

let state: Currency = "usd";
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach(l => l());
}

// Hydrate once at module load.
phoneStorage
  .getItem(STORAGE_KEY)
  .then(raw => {
    if (raw === "eur" || raw === "usd") {
      state = raw;
      emit();
    }
  })
  .catch(error => {
    // Logged, not swallowed: silently falling back to USD is how a user whose
    // preference stopped persisting would never find out.
    logger.warn("wallet.currency_hydrate_failed", { error: String(error) });
  });

export const currencyStore = {
  getState: (): Currency => state,
  set: (c: Currency) => {
    if (state === c) return;
    state = c;
    phoneStorage.setItem(STORAGE_KEY, c).catch(error => {
      logger.warn("wallet.currency_persist_failed", { error: String(error) });
    });
    emit();
  },
  toggle: () => {
    currencyStore.set(state === "usd" ? "eur" : "usd");
  },
  subscribe: (cb: () => void) => {
    listeners.add(cb);
    return () => {
      listeners.delete(cb);
    };
  },
};

export function useCurrency(): Currency {
  return useSyncExternalStore(
    currencyStore.subscribe,
    currencyStore.getState,
    currencyStore.getState,
  );
}
