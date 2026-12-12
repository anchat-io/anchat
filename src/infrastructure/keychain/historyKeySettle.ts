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
 * The asks come on `UNLOCK_SETTLE_WAITS_MS`, about a minute in all, then every
 * `UNLOCK_SETTLE_SLOW_MS` while the app stays in the foreground, so a person who stays in the app
 * is not left with a closed history. The count chooses the pace only: no state follows from it. NEVER LEFT WITHOUT AN ASK: an app behind is not asked on the
 * slow repeat, and its return to the front asks again from the shortest wait (a reload, which
 * makes no foreground edge, is asked by the waits themselves). Once nothing is pending the count
 * starts again. A lock, a
 * new trigger (`restartHistoryKeySettle`) and a stack going (`forgetHistoryKeySettleRoot`) end or
 * restart it. One timer for all roots, one ask at a time.
 *
 * HELD BACK IS A STATE, FROM THE KEYSTORE'S ANSWERS. Two HISTORY_KEYSTORE_LOCKED answers in a row
 * (no lock screen before or after the read, and the Keystore refusing: a wake inside the lock
 * delay passed the keyguard with no credential; one alone may be the moment of an unlock) hold
 * it back: no ask can open it until the
 * phone's credential is typed (`historyCredentialUnlock.ts`) or the phone is locked and unlocked.
 * Said by name (`historyKeyHeldBackState`: "ask", or "relock" once a confirmed credential did not
 * open it either), heard with `onHistoryKeyHeldBackStateChanged`, until an ask is answered, the
 * device locks, or no root is pending any more. The asks go on meanwhile (they are asks, never a
 * bound). A HISTORY_UNLOCK_PENDING answer (locked before the read) is the moment of an unlock and
 * holds nothing back, however many come.
 * MUTATION: held back after the waits — a real lag is shown a PIN sheet, and the bug's state
 *   waits a minute for its way out.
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
/** Past the waits: the slow pace (in the foreground only). Chooses the pace, nothing else. */
let slowPace = false;
/** The Keystore answered HISTORY_KEYSTORE_LOCKED twice in a row with a root still pending. */
let heldBack = false;
/**
 * HISTORY_KEYSTORE_LOCKED answers in a row: held back at the second. One alone may be the moment
 * of an unlock (the lock screen gone, the Keystore not told yet); the next ask, a quarter of a
 * second on, says which.
 */
let keystoreLockedAnswers = 0;
/** A confirmed phone credential did not open the Keystore either (`noteCredentialRefused`). */
let credentialRefused = false;
/** What a screen shows of the history key: nothing, the credential's ask, or a relock's. */
export type HistoryKeyHeldBackState = "no" | "ask" | "relock";
const heldBackListeners = new Set<(state: HistoryKeyHeldBackState) => void>();
/** Waiters for the next answer of an ask (`nextHistoryKeySettleAnswer`). */
const answerWaiters = new Set<(answer: "opened" | "held" | "locked") => void>();
let asking = false;
let foregroundSub: NativeEventSubscription | null = null;
/** The return to the front, while a root is pending and the slow repeat waits for it. */
let pendingForegroundSub: NativeEventSubscription | null = null;
let unlockEventsOff: (() => void) | null = null;

/**
 * What a screen shows of the history key: "no" (nothing held back), "ask" (the Keystore stays
 * locked on an unlocked phone: the phone's credential opens it), "relock" (a confirmed credential
 * did not: only a lock and an unlock of the phone will).
 */
export function historyKeyHeldBackState(): HistoryKeyHeldBackState {
  if (!heldBack) return "no";
  return credentialRefused ? "relock" : "ask";
}

/** Hear `historyKeyHeldBackState` change. Returns the unsubscribe. */
export function onHistoryKeyHeldBackStateChanged(
  cb: (state: HistoryKeyHeldBackState) => void,
): () => void {
  heldBackListeners.add(cb);
  return () => {
    heldBackListeners.delete(cb);
  };
}

function setHeldBack(next: boolean): void {
  const before = historyKeyHeldBackState();
  if (next && !heldBack) {
    // Once per episode: the state is the bug's, named for the device log.
    logger.warn("atrest.keystore_locked_while_unlocked", { roots: pendingRoots.size });
  }
  heldBack = next;
  if (!next) credentialRefused = false;
  sayState(before);
  // No longer held back: whoever waits on an answer is not left waiting (a lock said "locked"
  // first, `stopHistoryKeySettle`).
  if (!next && before !== "no") sayAnswer("opened");
}

function sayState(before: HistoryKeyHeldBackState): void {
  const now = historyKeyHeldBackState();
  if (now === before) return;
  for (const cb of [...heldBackListeners]) cb(now);
}

/**
 * A confirmed phone credential did not open the Keystore: only a lock and an unlock of the phone
 * will. The state turns "relock", and no sheet is opened by the app again in this episode.
 */
export function noteCredentialRefused(): void {
  if (!heldBack) return;
  const before = historyKeyHeldBackState();
  credentialRefused = true;
  sayState(before);
}

/**
 * The next ask's answer: "opened" (a root answered), "held" (the Keystore still held back), or
 * "locked" (the device locked, or nothing is pending any more). The credential's coordinator
 * waits on it after its trigger: a read is the fact, no timer of its own.
 */
export function nextHistoryKeySettleAnswer(): Promise<"opened" | "held" | "locked"> {
  if (pendingRoots.size === 0 && !heldBack) return Promise.resolve("locked");
  return new Promise(resolve => answerWaiters.add(resolve));
}

function sayAnswer(answer: "opened" | "held" | "locked"): void {
  const waiters = [...answerWaiters];
  answerWaiters.clear();
  for (const resolve of waiters) resolve(answer);
}

/**
 * A read of `rootId` was refused HISTORY_UNLOCK_PENDING, or HISTORY_KEYSTORE_LOCKED
 * (`keystoreLocked`: held back at once): it is asked again shortly.
 * MUTATION: `keystoreLocked` ignored — the bug's state is shown nothing, and the history stays
 *   closed with no way out but the power button.
 */
export function noteHistoryKeyPending(
  rootId: string,
  opts: { keystoreLocked?: boolean } = {},
): void {
  pendingRoots.add(rootId);
  // A read's answer is the first of the two at most: reads of several roots at the same moment
  // are one answer. The next ask's probe is the second.
  if (opts.keystoreLocked) keystoreLockedAnswers = Math.max(keystoreLockedAnswers, 1);
  else keystoreLockedAnswers = 0;
  scheduleAsk();
}

/**
 * One more HISTORY_KEYSTORE_LOCKED answer: held back from the second in a row.
 * MUTATION: held at the first — a normal unlock read in its moment opens the PIN sheet.
 */
function noteKeystoreLocked(): void {
  keystoreLockedAnswers += 1;
  if (keystoreLockedAnswers >= 2) setHeldBack(true);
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
  sayAnswer("locked");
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
    sayAnswer("locked");
  }
}

function resetCount(): void {
  asks = 0;
  slowPace = false;
  keystoreLockedAnswers = 0;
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
  // Past the waits: the slow pace. The count decides no state (held back is an answer's).
  if (!slowPace && asks >= UNLOCK_SETTLE_WAITS_MS.length) slowPace = true;
  let waitMs: number;
  if (slowPace) {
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
    if (slowPace && !foreground()) {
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

type ProbeAnswer = "answered" | "pending" | "held" | "locked";

async function probe(rootId: string): Promise<ProbeAnswer> {
  try {
    // Null: the probe could not ask (not even the device): no answer, still pending.
    return (await historyKeyProbe(rootId)) === true ? "answered" : "pending";
  } catch (err) {
    const code = codeOf(err);
    if (code === "HISTORY_UNLOCK_PENDING") return "pending";
    if (code === "HISTORY_KEYSTORE_LOCKED") return "held";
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
  let answer: ProbeAnswer = "pending";
  try {
    const roots = [...pendingRoots];
    // One Keystore operation per ask, a registered vault's root first: its answer is the device's.
    // MUTATION: every root probed at once — as many StrongBox operations for one answer.
    const asked = roots.find(rootId => findHistoryVault(rootId) !== null) ?? roots[0];
    answer = asked === undefined ? "pending" : await probe(asked);
    if (answer === "held") noteKeystoreLocked();
    else keystoreLockedAnswers = 0;
    if (answer !== "pending" && answer !== "held") {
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
  // The ask's answer, to whoever waits on it (a lag's "pending" answers nothing yet).
  if (answered.length > 0) sayAnswer("opened");
  else if (answer === "held") sayAnswer("held");
  else if (answer === "locked") sayAnswer("locked");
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
