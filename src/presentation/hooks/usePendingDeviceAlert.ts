/**
 * Is there a device on this account the owner has not acknowledged?
 *
 * Local only, and deliberately so: this drives a marker in the settings list,
 * which must not pay a network round trip to render. The roster fetch that
 * discovers an addition happens once at boot; this only shows what the stack
 * read from what that left behind (the stack reads it as a job of its
 * lifetime and publishes it; this hook does no database read).
 */

import { useCallback, useSyncExternalStore } from "react";

import { authStore } from "@/state/stores/authStore";
import type { PendingDevice } from "@/data/crypto/v2/ownRosterDiff";
import { pendingDevicesTopic } from "@/infrastructure/sync/ownDevicesView";
import { useInfra } from "./useInfraReactivity";

function readUserId(): string | null {
  return authStore.getState().userId ?? null;
}

const NONE: PendingDevice[] = [];

/** Whether any device is waiting for the owner's "was this you?". */
export function usePendingDeviceAlert(): boolean {
  return usePendingDevices().length > 0;
}

/**
 * The devices themselves, for the app-wide alert that names them.
 * Empty on a device this account has removed.
 *
 * The alert is mounted once, at the root, before the per-account infra exists,
 * and it outlives logouts and account switches, so it follows `useInfra()`.
 */
export function usePendingDevices(): PendingDevice[] {
  const infra = useInfra();
  const userId = useSyncExternalStore(authStore.subscribe, readUserId, readUserId);
  const subscribe = useCallback(
    (onChange: () => void) =>
      infra && userId ? infra.emitter.on(pendingDevicesTopic(userId), onChange) : () => {},
    [infra, userId],
  );
  const read = useCallback(
    () => (infra && userId ? infra.pendingDevices() : null),
    [infra, userId],
  );
  // Not read yet (null) is its own fact in the stack's value; the alert has
  // nothing to name until it is read, so it treats it as none.
  return useSyncExternalStore(subscribe, read, read) ?? NONE;
}
