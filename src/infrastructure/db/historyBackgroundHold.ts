/**
 * Work that keeps the history vault open past the app leaving the foreground.
 *
 * The vault closes when the app goes to the background (`historyDrain.ts`), at once, unless work
 * that runs in background time the OS granted holds it: the outbox's drain at leaving
 * (`OutboxLifecycleGuard`) sends what the user just did, and every send opens its planned event
 * from the history. While that time is held the process is neither suspended (iOS) nor frozen
 * (Android: the time is a running service), and the drain is bounded by it; the vault closes
 * when the last hold is released. A hold taken after the vault closed does not open it again,
 * and the device's lock closes it whatever is held.
 */

const holds = new Set<symbol>();
const releasedListeners = new Set<() => void>();

/** Hold the vault open for `name`'s work. Returns the release (idempotent). */
export function holdHistoryOpen(name: string): () => void {
  const hold = Symbol(name);
  holds.add(hold);
  return () => {
    if (!holds.delete(hold)) return;
    if (holds.size === 0) for (const cb of [...releasedListeners]) cb();
  };
}

/** Whether any work holds the vault open now. */
export function historyOpenHeld(): boolean {
  return holds.size > 0;
}

/** Hear the last hold being released. Returns the unsubscribe. */
export function onHistoryHoldsReleased(cb: () => void): () => void {
  releasedListeners.add(cb);
  return () => {
    releasedListeners.delete(cb);
  };
}
