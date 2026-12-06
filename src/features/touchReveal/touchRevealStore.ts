/**
 * touchRevealStore — singleton in-memory store + subscriber pattern for
 * the master Touch Reveal toggle.
 *
 * Why this exists: `useTouchReveal` is consumed in two places at once
 * (the Settings screen toggle row AND the global `TouchRevealProvider`
 * that drives every `PrivacyShield`). With a plain `useState` inside the hook,
 * each call gets its OWN state — so toggling in Settings would update the
 * Settings copy but not the Provider's copy, and the rest of the UI wouldn't
 * react until the app was restarted (and the Provider's mount re-read the DB).
 *
 * This store fans state changes out to every hook instance synchronously.
 * Persistence still goes through `user_settings`; the store mirrors that DB
 * row in memory.
 */

import { useSyncExternalStore } from "react";

let masterEnabled = false;
const listeners = new Set<() => void>();

function emit(): void {
  listeners.forEach(listener => listener());
}

export const touchRevealStore = {
  getMaster: (): boolean => masterEnabled,
  subscribe: (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  setMaster: (next: boolean): void => {
    if (masterEnabled === next) return;
    masterEnabled = next;
    emit();
  },
  reset: (): void => {
    if (!masterEnabled) return;
    masterEnabled = false;
    emit();
  },
};

const getMaster = () => masterEnabled;

/** Reactive read of the master toggle. */
export function useMasterEnabled(): boolean {
  return useSyncExternalStore(touchRevealStore.subscribe, getMaster, getMaster);
}
