/**
 * Where THIS device stands in its account, reactively — for the
 * admission and removed screens.
 *
 * A subscriber, not a reader: the stack reads the standing as a job
 * of its own lifetime (`infra.deviceStanding()`), so a teardown waits for the
 * read, and emits `thisDeviceStandingTopic` on every change of the full value.
 * This hook does no database read. Every mounted instance used to run its own
 * and the teardown closed the database under them.
 */

import { useCallback, useSyncExternalStore } from "react";

import { authStore } from "@/state/stores/authStore";
import {
  thisDeviceStandingTopic,
  type ThisDeviceStanding,
} from "@/infrastructure/crypto/deviceStanding";
import { useInfra } from "./useInfraReactivity";

function readUserId(): string | null {
  return authStore.getState().userId ?? null;
}

/** Null until the stack's first read lands (and while signed out). */
export function useThisDeviceStanding(): ThisDeviceStanding | null {
  const infra = useInfra();
  const userId = useSyncExternalStore(authStore.subscribe, readUserId, readUserId);
  const subscribe = useCallback(
    (onChange: () => void) =>
      infra && userId ? infra.emitter.on(thisDeviceStandingTopic(userId), onChange) : () => {},
    [infra, userId],
  );
  const read = useCallback(
    () => (infra && userId ? infra.deviceStanding() : null),
    [infra, userId],
  );
  return useSyncExternalStore(subscribe, read, read);
}
