/**
 * The launch's upkeep that belongs to no session, mounted at the top of the account's providers
 * (`AccountProviders`): above auth, under the phone store's gate (`PhoneStoreGate`). Both read
 * ledgers kept in the phone store, so they start once it opened, never over one that cannot be:
 * the account's tree mounts while the store is still opening, and the two run in a leaf drawn
 * only once the verdict is `open` (its re-render costs nothing else).
 *
 * Written with `createElement` (the suite has no JSX transform).
 */
import { createElement, useSyncExternalStore } from "react";

import { usePendingPurgeRetry } from "@/features/settings/hooks/usePendingPurgeRetry";
import { usePendingVanishRetry } from "@/features/auth/appLock/usePendingVanishRetry";
import {
  getPhoneStoreVerdict,
  subscribePhoneStoreVerdict,
} from "@/infrastructure/phoneStore/phoneStoreVerdict";

const storeOpen = () => getPhoneStoreVerdict().kind === "open";

function OpenStoreUpkeep(): null {
  // Finish any account wipe that a locked Keychain interrupted. Above auth, because an
  // unfinished wipe belongs to no session and the device may never be signed in again.
  usePendingPurgeRetry();
  // Send a duress Vanish that had no connection, once there is one — behind
  // the app lock if need be.
  usePendingVanishRetry();
  return null;
}

export function LaunchUpkeep() {
  const open = useSyncExternalStore(subscribePhoneStoreVerdict, storeOpen, storeOpen);
  // MUTATION: run while the store is opening — the ledgers read over a store that may not open.
  return open ? createElement(OpenStoreUpkeep) : null;
}
