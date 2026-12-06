/**
 * One drain of a work queue at a time, and every caller waits for it.
 *
 * The key reconcile queue is drained from two places: after a sync batch
 * settles, and when a chat asks. They used to run side by side, so the same
 * conversation was reconciled twice at once — twice the fetch, the sealing and
 * the database writes, each refusing the other's session writes, and the same
 * rows reopened twice.
 *
 * - A call while a drain runs returns THAT drain: the caller waits for the work
 *   it queued instead of returning before it is done.
 * - The marker is cleared from the settled promise, never inside the drain: an
 *   empty queue finishes the body synchronously, before the caller could store
 *   the promise, and clearing it there would leave the drain marked running for
 *   good — no reconcile would ever run again.
 * - Work queued after the loop's last look starts a new drain — after a drain
 *   that finished, never after one that failed, which would restart itself in
 *   a tight loop. Nobody awaits that new drain, so its failure is handed to
 *   `onUnawaitedError` rather than left as an unhandled rejection.
 */
export function singleDrain(
  hasWork: () => boolean,
  pass: () => Promise<void>,
  onUnawaitedError: (err: unknown) => void,
): () => Promise<void> {
  let inFlight: Promise<void> | null = null;
  const drain = (): Promise<void> => {
    if (inFlight) return inFlight;
    const running = (async () => {
      while (hasWork()) await pass();
    })();
    inFlight = running;
    running.then(
      () => {
        inFlight = null;
        if (hasWork()) drain().catch(onUnawaitedError);
      },
      // A drain that FAILED is not started again here: a pass that throws with
      // work still queued would otherwise restart itself at once, forever. Its
      // callers hear the failure; the next request or settle drains again.
      () => {
        inFlight = null;
      },
    );
    return running;
  };
  return drain;
}
