/**
 * Asking again while the Keystore lags the phone's unlock.
 *
 * On Android the keyguard lets go before the Keystore counts the device unlocked; a history key
 * read in that moment is refused HISTORY_UNLOCK_PENDING (`historyKeyNative.ts`). Every trigger
 * that could have asked again (the unlock event, the app's foreground) has fired by then, so
 * without these asks whatever waited stayed waiting until the NEXT lock and unlock. Every
 * pending refusal is reported here with its root, whoever read: a registered vault, a new
 * database's layout, the login picker's avatar, the session's wallet password.
 *
 * Each ask probes the roots still pending. A root the Keystore now hands over is the signal:
 *  - with a registered vault, the vault wiring is told (`onHistoryKeyReadable`), which opens the
 *    vault, and the vault's opening is the signal everything else hears (`HISTORY_UNLOCKED`,
 *    `onHistoryVaultUnlocked`), its refusals routed as at any unlock;
 *  - with none (no stack is up for it), the registry's signal is fired for it here.
 * A root the probe finds locked or refused for another reason is dropped: the lock and its
 * unlock, or the reader's own next attempt, say what follows.
 *
 * The asks come on `UNLOCK_SETTLE_WAITS_MS`, about a minute in all. Past it the Keystore still
 * refusing while the OS says unlocked is not the lag any more (a weak biometric or a trust agent
 * that never unlocks the Keystore): said once as an ERROR, and asked again every
 * `UNLOCK_SETTLE_SLOW_MS` while the app stays in the foreground, so a person who stays in the app
 * is not left with a closed history. A lock, a new trigger (`restartHistoryKeySettle`) and the
 * last stack going (`stopHistoryKeySettle`) end or restart it. One timer for all roots.
 */

import { AppState } from "react-native";
import { historyKeyRead } from "anchat-device-key";

import { logger } from "@/infrastructure/logger";
import { emitHistoryVaultUnlocked } from "@/data/crypto/v2/historyUnlockSignal";
import { findHistoryVault } from "@/data/crypto/v2/historyVault";

/** The waits between asks while a root stays pending. */
export const UNLOCK_SETTLE_WAITS_MS: readonly number[] = [
  250, 500, 1_000, 2_000, 4_000, 8_000, 15_000, 30_000,
];

/** Past the waits: the slow repeat, only while the app is in the foreground. */
export const UNLOCK_SETTLE_SLOW_MS = 30_000;

const pendingRoots = new Set<string>();
const readableListeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | null = null;
let asks = 0;
let gaveUp = false;

/** A read of `rootId` was refused HISTORY_UNLOCK_PENDING: it is asked again shortly. */
export function noteHistoryKeyPending(rootId: string): void {
  pendingRoots.add(rootId);
  scheduleAsk();
}

/**
 * Hear a root with a registered vault become readable (the vault wiring: it opens the vaults).
 * Returns the unsubscribe.
 */
export function onHistoryKeyReadable(cb: () => void): () => void {
  readableListeners.add(cb);
  return () => {
    readableListeners.delete(cb);
  };
}

/** A new trigger asks now: the waits start again from the shortest, for the roots still pending. */
export function restartHistoryKeySettle(): void {
  clearTimer();
  asks = 0;
  gaveUp = false;
  scheduleAsk();
}

/** The device locked, or no stack listens any more: nothing is asked again. */
export function stopHistoryKeySettle(): void {
  clearTimer();
  pendingRoots.clear();
  asks = 0;
  gaveUp = false;
}

function clearTimer(): void {
  if (timer !== null) clearTimeout(timer);
  timer = null;
}

function foreground(): boolean {
  return AppState.currentState === "active";
}

function scheduleAsk(): void {
  if (timer !== null || pendingRoots.size === 0) return;
  if (!gaveUp && asks >= UNLOCK_SETTLE_WAITS_MS.length) {
    gaveUp = true;
    logger.error("atrest.vault_unlock_still_pending", { asks, roots: pendingRoots.size });
  }
  let waitMs: number;
  if (gaveUp) {
    // Bounded by the foreground: a background app is asked again by its next trigger.
    if (!foreground()) return;
    waitMs = UNLOCK_SETTLE_SLOW_MS;
  } else {
    waitMs = UNLOCK_SETTLE_WAITS_MS[asks];
    asks += 1;
  }
  timer = setTimeout(() => {
    timer = null;
    if (gaveUp && !foreground()) return;
    void askAgain();
  }, waitMs);
}

function codeOf(err: unknown): string | null {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : null;
}

async function askAgain(): Promise<void> {
  const roots = [...pendingRoots];
  let vaultReadable = false;
  await Promise.all(
    roots.map(async rootId => {
      try {
        // The probe's bytes are not kept: the reader reads the key itself.
        await historyKeyRead(rootId);
      } catch (err) {
        if (codeOf(err) === "HISTORY_UNLOCK_PENDING") return;
        pendingRoots.delete(rootId);
        logger.info("atrest.history_key_settle_dropped", { code: codeOf(err) });
        return;
      }
      pendingRoots.delete(rootId);
      if (findHistoryVault(rootId)) vaultReadable = true;
      else emitHistoryVaultUnlocked(rootId);
    }),
  );
  if (vaultReadable) {
    if (readableListeners.size > 0) {
      for (const cb of [...readableListeners]) cb();
    } else {
      // A vault registered with no wiring on it: asked to open here, its refusal said by name.
      for (const rootId of roots) {
        findHistoryVault(rootId)
          ?.unlock()
          .catch(err =>
            logger.error("atrest.vault_unlock_failed", {
              trigger: "unlock_settling",
              message: (err as Error)?.message ?? String(err),
            }),
          );
      }
    }
  }
  scheduleAsk();
}
