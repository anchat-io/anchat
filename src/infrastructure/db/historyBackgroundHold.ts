/**
 * Work that keeps the history vault open while the app is in the background.
 *
 * The vault closes when the app goes to the background (`historyDrain.ts`), unless work that runs
 * in background time the OS granted holds it: the outbox's drains (`OutboxLifecycleGuard`) send
 * what the user did, and every send opens its planned event from the history; mail that arrives
 * meanwhile is opened as it is in front. While that time is held the process is neither suspended
 * (iOS) nor frozen (Android: the time is a running service), and each hold ends with the time it
 * stands for. A hold taken while the app is behind opens the vault again (the read is the fact: it
 * opens only with the screen on and the device unlocked); the last hold let go closes it. The
 * device's lock closes it whatever is held.
 */

import { AppState } from "react-native";

const holds = new Set<symbol>();
const releasedListeners = new Set<() => void>();
const heldListeners = new Set<() => void>();
/** Holds that a device lock waits for too (`holdHistoryThroughLock`): a subset of `holds`. */
const lockHolds = new Set<symbol>();
const lockReleasedListeners = new Set<() => void>();
/** Asked at a device lock whether a send the user started is in flight, and if so held for it. */
let deviceLockDeferrer: (() => boolean) | null = null;

/** Hold the vault open for `name`'s work. Returns the release (idempotent). */
export function holdHistoryOpen(name: string): () => void {
  return takeHold(Symbol(name));
}

/** Take `hold`: the vault is held open until the release returned (idempotent) is called. */
function takeHold(hold: symbol): () => void {
  const first = holds.size === 0;
  holds.add(hold);
  if (first) for (const cb of [...heldListeners]) cb();
  return () => {
    if (!holds.delete(hold)) return;
    // A lock that waited for this hold is carried out first, then the background's rule.
    if (lockHolds.delete(hold) && lockHolds.size === 0) {
      for (const cb of [...lockReleasedListeners]) cb();
    }
    if (holds.size === 0) for (const cb of [...releasedListeners]) cb();
  };
}

/**
 * Hold the vault open through a device lock (the screen off, a screensaver, the keyguard) for
 * `name`'s work: the sends the user started before it, which every step of needs the history (a
 * row's ratchet state, its planned event, an attachment's key). Taken only in background time
 * the OS grants, and bounded by it; the lock is carried out when the last one is let go
 * (`onLockHoldsReleased`). Also a hold behind (`holdHistoryOpen`). Returns the release.
 */
export function holdHistoryThroughLock(name: string): () => void {
  const hold = Symbol(name);
  // A lock hold before it is a hold: the first one taken behind opens the vault, and a lock heard
  // in that opening already finds it.
  lockHolds.add(hold);
  return takeHold(hold);
}

/** Whether a device lock waits now (`holdHistoryThroughLock`). */
export function historyHeldThroughLock(): boolean {
  return lockHolds.size > 0;
}

/** Hear the last hold a device lock waits for being let go. Returns the unsubscribe. */
export function onLockHoldsReleased(cb: () => void): () => void {
  lockReleasedListeners.add(cb);
  return () => {
    lockReleasedListeners.delete(cb);
  };
}

/**
 * Who is asked at a device lock (the outbox guard): true when it holds the vault through the
 * lock for sends in flight, false when nothing is in flight and the lock goes at once.
 */
export function setDeviceLockDeferrer(deferrer: (() => boolean) | null): void {
  deviceLockDeferrer = deferrer;
}

/** Asked by the lock (`historyDrain.ts`): whether it waits for sends in flight. */
export function deviceLockDeferred(): boolean {
  if (lockHolds.size > 0) return true;
  return deviceLockDeferrer?.() === true;
}

const deviceUnlockedListeners = new Set<() => void>();

/** Hear the device unlocked (`historyDrain.ts`): a lock waiting for sends is moot. */
export function onDeviceUnlockedForHolds(cb: () => void): () => void {
  deviceUnlockedListeners.add(cb);
  return () => {
    deviceUnlockedListeners.delete(cb);
  };
}

/** Said by the device's unlock (`historyDrain.ts`), after the lock waiting for sends is dropped. */
export function noteDeviceUnlocked(): void {
  for (const cb of [...deviceUnlockedListeners]) cb();
}

/** Whether any work holds the vault open now. */
export function historyOpenHeld(): boolean {
  return holds.size > 0;
}

/** Whether a vault may be opened now: the app is not behind, or work holds it open there. */
export function historyMayOpenNow(): boolean {
  return AppState.currentState !== "background" || holds.size > 0;
}

/** Hear the last hold being released. Returns the unsubscribe. */
export function onHistoryHoldsReleased(cb: () => void): () => void {
  releasedListeners.add(cb);
  return () => {
    releasedListeners.delete(cb);
  };
}

/** Hear the first hold being taken (none was held). Returns the unsubscribe. */
export function onHistoryHeld(cb: () => void): () => void {
  heldListeners.add(cb);
  return () => {
    heldListeners.delete(cb);
  };
}

/** The vaults' last opening asked (`unlockRegisteredVaults`), settled whatever it answered. */
let opening: Promise<void> = Promise.resolve();

/** The opening just asked of the vaults: a holder that needs them open waits for its answer. */
export function noteHistoryOpening(asked: Promise<unknown>): void {
  opening = asked.then(
    () => undefined,
    () => undefined,
  );
}

/**
 * Settles once the last opening asked has answered, or after `boundMs`: a hold taken behind
 * opens the vault with a read, and work that needs it (a send) starts after that read.
 */
export function historyOpeningSettled(boundMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    opening,
    new Promise<void>(resolve => {
      timer = setTimeout(resolve, boundMs);
    }),
  ]).finally(() => clearTimeout(timer));
}
