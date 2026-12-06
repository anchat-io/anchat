/**
 * useLocalFirstBootstrap — tells React whether the local-first infra for this
 * user is ready.
 *
 * It no longer builds or tears anything down. That moved to
 * `infraLifecycle`, which follows `authStore` and belongs to the process:
 * owned by this hook, a remounted AuthProvider brought a second bootstrap chain
 * that did not know the first existed, and an account import ran two infra
 * stacks for the same user at once. What is left here is the part
 * that is genuinely React's business — gating render on readiness.
 *
 * Returns `ready` which providers/screens can gate on so hooks don't call
 * `getLocalFirstInfra()` before init completes (otherwise they throw).
 */

import { useEffect, useSyncExternalStore } from "react";
import {
  getInfraReadiness,
  startInfraLifecycle,
  subscribeInfraReadiness,
} from "@/infrastructure/infraLifecycle";

interface BootstrapState {
  /** The infra for this user is up: local db, outbox, rpc. True during onboarding. */
  ready: boolean;
  /**
   * This user's account is live — it finished signup on this device and the
   * infra syncs for it. Everything that acts for the account (sync, presence,
   * calls, device registration, tier reconcile) starts on this, never on
   * `ready`: during onboarding the account is unfinished and the server refuses
   * it.
   */
  live: boolean;
  error: Error | null;
}

export function useLocalFirstBootstrap(userId: string | undefined): BootstrapState {
  useEffect(() => {
    startInfraLifecycle();
  }, []);

  const readiness = useSyncExternalStore(
    subscribeInfraReadiness,
    getInfraReadiness,
    getInfraReadiness,
  );

  return {
    // Ready for THIS user, not merely "some infra exists" — during an account
    // switch the previous user's stack is still promoted until it is shut down.
    ready: !!userId && readiness.userId === userId,
    live: !!userId && readiness.userId === userId && readiness.live,
    error: readiness.error,
  };
}
