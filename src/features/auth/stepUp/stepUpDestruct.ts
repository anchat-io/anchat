/**
 * The failed-attempts destruct, reached from a PIN asked for OUTSIDE the lock
 * screen — the step-up prompt, the App Lock settings gate. One place, so both
 * do the same thing.
 *
 * The app is LOCKED FIRST, then the destruct runs. Whatever it comes to — an
 * erase, a Vanish waiting for a connection, one this device can never send, a
 * failure — the app is not left open behind a prompt the threshold was reached
 * on, not even for the moment the destruct takes.
 */
import { runDestruct } from "@/features/auth/appLock/appLockDestruct";
import type { DestructAction } from "@/features/auth/appLock/types";
import { authStore } from "@/state/stores/authStore";
import { teardownLog } from "@/infrastructure/logger/teardownLog";

export async function runDestructBehindLock(
  rootId: string,
  action: DestructAction,
  lockApp: () => Promise<void>,
): Promise<void> {
  await lockApp();
  try {
    await runDestruct(action, rootId, authStore.getState().userId ?? "");
  } catch (err) {
    teardownLog.error("stepUp.destruct_exec_failed", {
      err: err instanceof Error ? err.message : String(err),
    });
  }
}
