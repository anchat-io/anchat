/**
 * An excursion the app itself started (`appExcursion.ts`: a picker, the camera, a share sheet)
 * keeps the history vault open while the app is behind for it.
 *
 * Otherwise the vault closes at once when the app leaves the foreground (`historyDrain.ts`), and
 * nothing behind opens it: a send on its way carries what it needs (`sendCapsules.ts`). An
 * excursion is begun only in front, with the vault open, so a hold never opens it; the last hold
 * let go while the app is behind closes it. The device's lock closes it at once, whatever is
 * held.
 */

import { AppState } from "react-native";

const holds = new Set<symbol>();
const releasedListeners = new Set<() => void>();

/** Hold the vault open for `name`'s excursion. Returns the release (idempotent). */
export function holdHistoryOpen(name: string): () => void {
  const hold = Symbol(name);
  holds.add(hold);
  return () => {
    if (!holds.delete(hold)) return;
    if (holds.size === 0) for (const cb of [...releasedListeners]) cb();
  };
}

/** Whether an excursion holds the vault open now. */
export function historyOpenHeld(): boolean {
  return holds.size > 0;
}

/**
 * Whether a vault may be read now: the app is not behind. Nothing reads the key behind, held or
 * not: an excursion keeps a vault already open, it never opens one.
 */
export function historyMayOpenNow(): boolean {
  return AppState.currentState !== "background";
}

/** Hear the last hold being released. Returns the unsubscribe. */
export function onHistoryHoldsReleased(cb: () => void): () => void {
  releasedListeners.add(cb);
  return () => {
    releasedListeners.delete(cb);
  };
}
