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
 * device's lock closes it at once, whatever is held: a send on its way carries what it needs
 * (`sendCapsules.ts`).
 */

import { AppState } from "react-native";

const holds = new Set<symbol>();
const releasedListeners = new Set<() => void>();
const heldListeners = new Set<() => void>();

/** Hold the vault open for `name`'s work. Returns the release (idempotent). */
export function holdHistoryOpen(name: string): () => void {
  const hold = Symbol(name);
  const first = holds.size === 0;
  holds.add(hold);
  if (first) for (const cb of [...heldListeners]) cb();
  return () => {
    if (!holds.delete(hold)) return;
    if (holds.size === 0) for (const cb of [...releasedListeners]) cb();
  };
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
