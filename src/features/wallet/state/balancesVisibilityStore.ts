/**
 * Balances visibility preference — when `hidden = true`, wallet amounts are
 * rendered as asterisks (***) on the home screen. Persisted across restarts.
 */

import { useSyncExternalStore } from "react";
import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";

const STORAGE_KEY = "@anchat:wallet-balances-hidden";

let state = false;
const listeners = new Set<() => void>();
function emit() {
  listeners.forEach(l => l());
}

phoneStorage
  .getItem(STORAGE_KEY)
  .then(raw => {
    if (raw === "1") {
      state = true;
      emit();
    }
  })
  .catch(() => {});

export const balancesVisibilityStore = {
  getState: () => state,
  set: (hidden: boolean) => {
    if (state === hidden) return;
    state = hidden;
    phoneStorage.setItem(STORAGE_KEY, hidden ? "1" : "0").catch(() => {});
    emit();
  },
  toggle: () => balancesVisibilityStore.set(!state),
  subscribe: (cb: () => void) => {
    listeners.add(cb);
    return () => {
      listeners.delete(cb);
    };
  },
};

export function useBalancesHidden(): boolean {
  return useSyncExternalStore(
    balancesVisibilityStore.subscribe,
    balancesVisibilityStore.getState,
    balancesVisibilityStore.getState,
  );
}
