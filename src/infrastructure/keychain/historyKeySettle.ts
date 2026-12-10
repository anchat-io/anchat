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
 * Each ask probes ONE root still pending (`historyKeyProbe`: no key bytes leave the module), a
 * registered vault's first. What it asks is the device's state, not the root's: the Keystore
 * hands every key that needs the device unlocked over from the same moment, so one answer is
 * every root's. (Each root asked at every ask was as many Keystore operations at once — seven
 * on a phone with seven accounts in its picker, each one of StrongBox's slow single sessions —
 * for one answer.) An answer is every pending root's signal, whatever it is:
 *  - with a registered vault, the vault wiring is told (`onHistoryKeyReadable`), which opens the
 *    vault, and the vault's opening is the signal everything else hears (`HISTORY_UNLOCKED`,
 *    `onHistoryVaultUnlocked`); a key the probe found gone or refused is read by the vault, whose
 *    refusal is routed as at any unlock;
 *  - with none (no stack is up for it), the registry's signal is fired for it here, and the
 *    reader's own read says what it finds.
 * A root with no key yet (a store refused before it landed) is answered by the device itself
 * (`historyKeyProbe`), never by another root's key. A probe still pending keeps the root; so does
 * one that could not ask at all (null). A probe that finds the device locked drops the root: the
 * lock and its unlock say what follows.
 *
 * A root whose reader must wait for an unlock no stack hears (a new database's layout refused for
 * the lock, `infraLifecycle.ts`) is held apart (`noteHistoryKeyAwaitingUnlock`) and probed again
 * when the app comes to the front, at the device's unlock event (a screen already in front over
 * the keyguard, a call's, makes no foreground edge), or at the next trigger.
 *
 * The asks come on `UNLOCK_SETTLE_WAITS_MS`, about a minute in all. Past it the Keystore still
 * refusing while the OS says unlocked is not the lag any more (a weak biometric or a trust agent
 * that never unlocks the Keystore): said once as an ERROR, and asked again every
 * `UNLOCK_SETTLE_SLOW_MS` while the app stays in the foreground, so a person who stays in the app
 * is not left with a closed history. NEVER LEFT WITHOUT AN ASK: an app behind is not asked on the
 * slow repeat, and its return to the front asks again from the shortest wait (a reload, which
 * makes no foreground edge, is asked by the waits themselves). Once nothing is pending the count
 * starts again. A lock, a
 * new trigger (`restartHistoryKeySettle`) and a stack going (`forgetHistoryKeySettleRoot`) end or
 * restart it. One timer for all roots, one ask at a time.
 *
 * HELD BACK IS A STATE. Past the waits the vault is not "locked" and not "opening": the OS says
 * unlocked and its key store keeps refusing. That is said by name (`historyKeyHeldBack`, heard
 * with `onHistoryKeyHeldBackChanged`) for a screen to show, from the moment the waits run out
 * until an ask is answered, the device locks, or no root is pending any more. A trigger (the
 * unlock event, the app's return, the app lock's release) asks again from the shortest wait,
 * and the state stands meanwhile.
 */

import { AppState, type NativeEventSubscription } from "react-native";
import { historyKeyProbe, onDeviceLockChange } from "anchat-device-key";

import { logger } from "@/infrastructure/logger";
import { emitHistoryVaultUnlocked } from "@/data/crypto/v2/historyUnlockSignal";
import { findHistoryVault } from "@/data/crypto/v2/historyVault";
import { historyMayOpenNow } from "@/infrastructure/db/historyBackgroundHold";

/** The waits between asks while a root stays pending. */
export const UNLOCK_SETTLE_WAITS_MS: readonly number[] = [
  250, 500, 1_000, 2_000, 4_000, 8_000, 15_000, 30_000,
];

/** Past the waits: the slow repeat, only while the app is in the foreground. */
export const UNLOCK_SETTLE_SLOW_MS = 30_000;

const pendingRoots = new Set<string>();
/** Roots whose reader waits for an unlock no stack may hear: probed at the foreground. */
const awaitingUnlock = new Set<string>();
const readableListeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | null = null;
let asks = 0;
let gaveUp = false;
/** Past the waits with a root still pending (`historyKeyHeldBack`). */
let heldBack = false;
const heldBackListeners = new Set<(heldBack: boolean) => void>();
let asking = false;
let foregroundSub: NativeEventSubscription | null = null;
/** The return to the front, while a root is pending and the slow repeat waits for it. */
let pendingForegroundSub: NativeEventSubscription | null = null;
let unlockEventsOff: (() => void) | null = null;

/**
 * Whether the history key is held back: the waits ran out with the OS saying unlocked and its
 * key store still refusing. Not "locked" and not "opening": a state of its own for the screens.
 */
export function historyKeyHeldBack(): boolean {
  return heldBack;
}

/** Hear `historyKeyHeldBack` change. Returns the unsubscribe. */
export function onHistoryKeyHeldBackChanged(cb: (heldBack: boolean) => void): () => void {
  heldBackListeners.add(cb);
  return () => {
    heldBackListeners.delete(cb);
  };
}

function setHeldBack(next: boolean): void {
  if (heldBack === next) return;
  heldBack = next;
  for (const cb of [...heldBackListeners]) cb(next);
}

/** A read of `rootId` was refused HISTORY_UNLOCK_PENDING: it is asked again shortly. */
export function noteHistoryKeyPending(rootId: string): void {
  pendingRoots.add(rootId);
  scheduleAsk();
}

/**
 * A reader of `rootId` was refused for the lock and nothing it has hears the unlock (no stack):
 * the root is probed when the app comes to the front (or at the next trigger), and its answer
 * fires the signal.
 */
export function noteHistoryKeyAwaitingUnlock(rootId: string): void {
  awaitingUnlock.add(rootId);
  foregroundSub ??= AppState.addEventListener("change", state => {
    if (state === "active") restartHistoryKeySettle();
  });
  unlockEventsOff ??= onDeviceLockChange(
    () => undefined,
    () => restartHistoryKeySettle(),
  );
}

/**
 * Hear a root with a registered vault answer (the vault wiring: it opens the vaults).
 * Returns the unsubscribe.
 */
export function onHistoryKeyReadable(cb: () => void): () => void {
  readableListeners.add(cb);
  return () => {
    readableListeners.delete(cb);
  };
}

/**
 * A new trigger asks now: the waits start again from the shortest, for the roots still pending
 * and those waiting for the unlock.
 */
export function restartHistoryKeySettle(): void {
  clearTimer();
  // Held until a probe answers: one that finds the device still locked keeps it held.
  for (const rootId of awaitingUnlock) pendingRoots.add(rootId);
  resetCount();
  scheduleAsk();
}

/**
 * The device locked: nothing pending is asked again (every reader meets the lock now, and the
 * unlock asks). Roots waiting for the unlock stay.
 */
export function stopHistoryKeySettle(): void {
  clearTimer();
  pendingRoots.clear();
  resetCount();
  setHeldBack(false);
}

/**
 * Nothing waits for `rootId`'s unlock any more (its account went): it is held no longer. A
 * pending read of the same root by another reader is still asked.
 */
export function releaseHistoryKeyAwaitingUnlock(rootId: string): void {
  awaitingUnlock.delete(rootId);
  if (awaitingUnlock.size === 0) releaseForeground();
}

/** A stack went: its own root is asked no more; the others' (the picker's, the wallet's) are. */
export function forgetHistoryKeySettleRoot(rootId: string): void {
  pendingRoots.delete(rootId);
  awaitingUnlock.delete(rootId);
  if (awaitingUnlock.size === 0) releaseForeground();
  if (pendingRoots.size === 0) {
    clearTimer();
    resetCount();
    setHeldBack(false);
  }
}

function resetCount(): void {
  asks = 0;
  gaveUp = false;
}

function clearTimer(): void {
  if (timer !== null) clearTimeout(timer);
  timer = null;
}

/** Nothing is held for the unlock any more: its triggers are let go. */
function releaseForeground(): void {
  foregroundSub?.remove();
  foregroundSub = null;
  unlockEventsOff?.();
  unlockEventsOff = null;
}

function foreground(): boolean {
  return AppState.currentState === "active";
}

/** A root is pending and the app is behind: its return asks again, from the shortest wait. */
function askAtForeground(): void {
  pendingForegroundSub ??= AppState.addEventListener("change", state => {
    if (state !== "active") return;
    releasePendingForeground();
    if (pendingRoots.size > 0) restartHistoryKeySettle();
  });
}

function releasePendingForeground(): void {
  pendingForegroundSub?.remove();
  pendingForegroundSub = null;
}

function scheduleAsk(): void {
  if (pendingRoots.size === 0) releasePendingForeground();
  if (asking || timer !== null || pendingRoots.size === 0) return;
  if (!gaveUp && asks >= UNLOCK_SETTLE_WAITS_MS.length) {
    gaveUp = true;
    logger.error("atrest.vault_unlock_still_pending", { asks, roots: pendingRoots.size });
    // MUTATION: not exposed — a screen can only say "locked" of a phone that is unlocked.
    setHeldBack(true);
  }
  let waitMs: number;
  if (gaveUp) {
    // Bounded by the foreground: a background app is asked again at its return.
    // MUTATION: nothing armed behind — a vault pending when the app left stays closed after it.
    if (!foreground()) {
      askAtForeground();
      return;
    }
    waitMs = UNLOCK_SETTLE_SLOW_MS;
  } else {
    waitMs = UNLOCK_SETTLE_WAITS_MS[asks];
    asks += 1;
  }
  timer = setTimeout(() => {
    timer = null;
    if (gaveUp && !foreground()) {
      askAtForeground();
      return;
    }
    void askAgain();
  }, waitMs);
}

function codeOf(err: unknown): string | null {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : null;
}

type ProbeAnswer = "answered" | "pending" | "locked";

async function probe(rootId: string): Promise<ProbeAnswer> {
  try {
    // Null: the probe could not ask (not even the device): no answer, still pending.
    return (await historyKeyProbe(rootId)) === true ? "answered" : "pending";
  } catch (err) {
    const code = codeOf(err);
    if (code === "HISTORY_UNLOCK_PENDING") return "pending";
    if (code === "HISTORY_LOCKED") return "locked";
    // The Keystore answered, with something the reader must see: its own read says it.
    logger.warn("atrest.history_key_settle_answered", { code });
    return "answered";
  }
}

async function askAgain(): Promise<void> {
  if (asking) return;
  asking = true;
  const answered: string[] = [];
  try {
    const roots = [...pendingRoots];
    // One Keystore operation per ask, a registered vault's root first: its answer is the device's.
    // MUTATION: every root probed at once — as many StrongBox operations for one answer.
    const asked = roots.find(rootId => findHistoryVault(rootId) !== null) ?? roots[0];
    const answer = asked === undefined ? "pending" : await probe(asked);
    if (answer !== "pending") {
      for (const rootId of roots) {
        pendingRoots.delete(rootId);
        if (answer === "answered") {
          answered.push(rootId);
          awaitingUnlock.delete(rootId);
        }
      }
    }
  } finally {
    asking = false;
  }
  if (awaitingUnlock.size === 0) releaseForeground();
  if (pendingRoots.size === 0) {
    // Nothing left: a later, ordinary lag starts from the shortest wait and is no failure.
    resetCount();
    setHeldBack(false);
  }
  const vaultRoots = answered.filter(rootId => findHistoryVault(rootId) !== null);
  for (const rootId of answered) {
    if (!vaultRoots.includes(rootId)) emitHistoryVaultUnlocked(rootId);
  }
  if (vaultRoots.length > 0) {
    if (readableListeners.size > 0) {
      for (const cb of [...readableListeners]) cb();
    } else if (historyMayOpenNow()) {
      // A vault registered with no wiring on it: asked to open here, its refusal said by name.
      // Never behind: the app's return opens it.
      for (const rootId of vaultRoots) {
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
