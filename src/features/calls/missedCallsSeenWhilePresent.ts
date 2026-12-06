/**
 * When the Calls tab may mark the missed calls seen: only while the person can see it — the app
 * in front (`active`) and no cover over it (the app lock, the removed-device or admission
 * screen, the duress hold).
 *
 * Navigation focus alone is not that. A phone pocketed with the Calls tab open keeps the tab
 * focused; a call missed then re-ran the mark on its `call_history_changed`, so the call nobody
 * saw was marked seen here — and, since the mark tells the account's other devices
 * (`calls.seen`), cleared on every one of them, notices included.
 *
 * So while the tab is focused this marks:
 *   - at once, if the person is present;
 *   - on every `call_history_changed` while present (a miss landing on the open tab);
 *   - when the person comes back to it: the app returns to the front, or a cover lifts.
 * Each asks presence again at the moment it marks, from the sources themselves, never from a
 * render that may lag behind the app leaving.
 */

export interface MissedCallsSeenWhilePresentDeps {
  /** Where the app is now (`currentLockAppState`). */
  appState: () => string;
  /** Whether a cover is over the app now (`isAppCovered`). */
  covered: () => boolean;
  subscribeAppState: (cb: (next: string) => void) => () => void;
  subscribeCover: (cb: () => void) => () => void;
  /** `call_history_changed` on the account's emitter; absent while there is no infra. */
  subscribeHistoryChanged?: (cb: () => void) => () => void;
  mark: () => void;
}

/** Watch while the Calls tab is focused; returns what ends the watch (the focus left). */
export function watchMissedCallsSeenWhilePresent(
  deps: MissedCallsSeenWhilePresentDeps,
): () => void {
  const markIfPresent = () => {
    // MUTATION: marked whatever — a pocketed phone clears a call nobody saw, on every device.
    if (deps.appState() !== "active" || deps.covered()) return;
    deps.mark();
  };
  markIfPresent();
  const offs = [
    deps.subscribeAppState(next => {
      if (next === "active") markIfPresent();
    }),
    deps.subscribeCover(markIfPresent),
    // A miss can land WHILE the tab is open (its row flips to MISSED). The mark emits only
    // when it flipped a row, so the follow-up finds nothing and stays quiet: no loop.
    ...(deps.subscribeHistoryChanged ? [deps.subscribeHistoryChanged(markIfPresent)] : []),
  ];
  return () => {
    for (const off of offs) off();
  };
}
