/**
 * Global app-lock visibility signal.
 *
 * The app-lock overlay (BiometricAuthGate → BiometricLockScreen) is an
 * ABSOLUTELY-POSITIONED IN-TREE View — deliberately NOT a native `<Modal>`
 * (a native Modal stranded the app on a black screen after a call —
 * confirmed AGAIN when we briefly tried it). But a react-native `<Modal>` renders
 * in a SEPARATE NATIVE WINDOW that always composites ABOVE the entire React root
 * regardless of zIndex/elevation, so any open modal (the public-groups `AppModal`,
 * the global `ThemedAlert`, CreateGroupModal, …) floats OVER the in-tree lock —
 * the lock appears "behind" the modal.
 *
 * Rather than reintroduce the native-Modal lock, we HIDE those native
 * modals while the lock is engaged — the secure-messenger standard. This tiny
 * module is the single source of that signal: the gate sets it, the native-Modal
 * components read it and set `visible={visible && !locked}` so they never render
 * above the lock.
 *
 * The app's alert (`showAlert`) is gated the same way on Android;
 * only an alert a cover raises for itself (`aboveCover`) is drawn above it. On
 * iOS `showAlert` is the system alert, an OS window JS cannot gate: if one is
 * open when the app re-locks it can still float above the in-tree lock there.
 * Rare (alerts are seldom left open across a background) and iOS-only.
 */
import { useSyncExternalStore } from "react";
import { authStore } from "@/state/stores/authStore";

let locked = false;
/**
 * The removed-device screen (`DeviceRemovedGate`) covers the app the same way
 * and needs the same thing from the native modals. A second flag, not a
 * shared one: the lock clearing on unlock must not uncover a removed device.
 */
let removedCover = false;
/**
 * The admission screen (`DeviceAdmissionGate`) covers the app while
 * this device is not yet a device of its account. Its own flag for the same
 * reason: the lock clearing, or the removal cover clearing, must not uncover it.
 */
let admissionCover = false;
/**
 * The duress hold (`DuressHoldCover`): a destruct raised its blank cover and
 * could not finish, so the blank stays until the erase or a restart — lowering
 * it onto a "Wrong PIN" pad would tell a coercer the PIN was special.
 * Nothing lowers it but the end of the session it was
 * raised in (`releaseDuressHold`): the erase, or the app closing.
 */
let duressHold = false;
const listeners = new Set<() => void>();

function notify(): void {
  for (const l of Array.from(listeners)) l();
}

/** Set by BiometricAuthGate whenever the lock overlay engages/disengages. */
export function setAppLockVisible(next: boolean): void {
  if (next === locked) return;
  locked = next;
  notify();
}

/** Set by DeviceRemovedGate whenever the removed-device screen shows/hides. */
export function setDeviceRemovedCoverVisible(next: boolean): void {
  if (next === removedCover) return;
  removedCover = next;
  notify();
}

/** Set by DeviceAdmissionGate whenever the admission screen shows/hides. */
export function setDeviceAdmissionCoverVisible(next: boolean): void {
  if (next === admissionCover) return;
  admissionCover = next;
  notify();
}

/**
 * Raise the duress hold. It lasts until the session it was raised in ends —
 * watched here, not by a render: once the erase clears the session, nothing
 * may stay covered (native modals, alerts, the step-up) and the next sign-in
 * in this process must not open onto a blank.
 */
export function holdDuressCover(): void {
  if (duressHold) return;
  // No session left (an erase that failed after clearing it): nothing to hold
  // over, and a hold raised now would outlast it into the next sign-in.
  if (!authStore.getState().userId) return;
  duressHold = true;
  notify();
  const off = authStore.subscribe(() => {
    if (authStore.getState().userId) return;
    off();
    duressHold = false;
    notify();
  });
}

function covered(): boolean {
  return locked || removedCover || admissionCover || duressHold;
}

function held(): boolean {
  return duressHold;
}

/**
 * Whether an in-tree cover is over the app now (outside React;
 * `useAppLockActive` inside it). Asked again by a pass about to sign for the
 * person in front of the phone, which must not proceed behind the lock.
 */
export function isAppCovered(): boolean {
  return covered();
}

/**
 * Every change of the covers (outside React). The Calls tab marks its missed calls seen when
 * the lock lifts over it (`missedCallsSeenWhilePresent.ts`). Returns the unsubscribe.
 */
export function subscribeAppCover(cb: () => void): () => void {
  return subscribe(cb);
}

/** Whether the duress hold is up (outside React; `useDuressHold` inside it). */
export function isDuressHeld(): boolean {
  return duressHold;
}

/** True once a duress destruct left its blank cover up (`holdDuressCover`). */
export function useDuressHold(): boolean {
  return useSyncExternalStore(subscribe, held, held);
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

/**
 * True while an in-tree cover — the app lock, the removed-device screen or the
 * admission screen — is over the app. Native `<Modal>` primitives read this and set
 * `visible={visible && !locked}` so they never render above it.
 */
export function useAppLockActive(): boolean {
  return useSyncExternalStore(subscribe, covered, covered);
}
