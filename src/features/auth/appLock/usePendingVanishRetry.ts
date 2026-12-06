/**
 * Run a duress Vanish that could not be sent, once the phone is online
 * (`pendingVanish`).
 *
 * Tried on launch, on every return to the foreground, and whenever the
 * connection comes back — only for the account the vanish was asked for, only
 * while connected, and never over another teardown. It runs exactly as the
 * duress path does: blank cover, signed, sent, erased, nothing on screen. If
 * it still cannot be sent, the intent stays for the next try.
 *
 * Mounted once, at the root: the account signed in when the connection
 * returns may be behind the app lock, and that is precisely when it must run.
 */
import { useEffect, useRef } from "react";
import { AppState, type AppStateStatus } from "react-native";

import { tryGetLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { authStore } from "@/state/stores/authStore";
import { useInfraTick } from "@/presentation/hooks/useInfraReactivity";
import { isVanishInProgress } from "@/shared/vanishInProgress";
import { readPendingVanish } from "@/shared/pendingVanish";
import { runPendingVanishIfDue } from "./pendingVanishRetry";
// Static: the retry's erase must not wait for the bundler.
import { vanishEverywhere } from "./appLockDestruct";
import { teardownLog } from "@/infrastructure/logger/teardownLog";

export function usePendingVanishRetry(): void {
  const infraTick = useInfraTick();
  const running = useRef(false);

  useEffect(() => {
    const infra = tryGetLocalFirstInfra();

    const run = () => {
      if (running.current) return;
      running.current = true;
      void runPendingVanishIfDue({
        read: readPendingVanish,
        account: () => authStore.getState(),
        connected: () => !!infra && infra.rpc.getConnectionState() === "connected",
        busy: () => authStore.getIsLoggingOut() || isVanishInProgress(),
        vanish: async (rootId, userId) => {
          teardownLog.warn("appLock.vanish_pending_retry", {});
          return vanishEverywhere(rootId, userId, { retry: true });
        },
      })
        .catch(err =>
          teardownLog.error("appLock.vanish_pending_retry_failed", {
            error: err instanceof Error ? err.message : String(err),
          }),
        )
        .finally(() => {
          running.current = false;
        });
    };

    run();
    const sub = AppState.addEventListener("change", (state: AppStateStatus) => {
      if (state === "active") run();
    });
    const offConnection = infra
      ? infra.rpc.onStateChange(state => {
          if (state === "connected") run();
        })
      : () => undefined;
    return () => {
      sub.remove();
      offConnection();
    };
  }, [infraTick]);
}
