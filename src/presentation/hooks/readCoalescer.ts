/**
 * Who may read the chat's whole window, and when it must read again.
 *
 * The full enriched read is the most expensive query in the chat path, and a
 * sync catch-up can ask for it dozens of times in a burst. So at most ONE read
 * is in flight, and every request that lands during it collapses into a single
 * trailing re-run: a 30-event burst costs 2 reads, not 30.
 *
 * A single-row patch is the other writer of the list, and the full read is the
 * drift safety net under it (the rule: "Incremental list updates"). The
 * two meet in one place: a read that STARTED before a patch landed holds a
 * window older than the patch, and when it finishes it writes that window over
 * it. A message taken back while the mount read was in flight came back as a
 * PENDING bubble that way: the patch dropped the row, the read —
 * begun earlier — put the old window back. So a patch that lands while a read is
 * in flight asks for a re-run (`patchLanded`), and the read reconciles at once.
 *
 * Pure, no React, no I/O: the specs drive it with scripted reads.
 */

interface ReadCoalescer {
  /**
   * Ask for a full read. `reason` is carried to the read's log (what asked is
   * the difference between a number and a diagnosis); the last one wins.
   */
  schedule(reason?: string): Promise<void>;
  /**
   * A single-row patch has just changed the list. A read in flight began before
   * it and would overwrite it, so it runs once more when it ends, logged as
   * `patch-landed`; with none in flight, nothing is owed.
   */
  patchLanded(): void;
  /** Why the read now running (or last run) was asked for. */
  readonly reason: string;
  /**
   * Resolves once no read is in flight — after the trailing re-run a request
   * made during one asked for. What a caller that changed the window awaits
   * before it may say the list shows the change: `schedule` returns
   * at once when a read is already running.
   */
  whenIdle(): Promise<void>;
}

export function createReadCoalescer(
  read: () => Promise<void>,
  isCancelled: () => boolean,
): ReadCoalescer {
  let inFlight = false;
  let rerun = false;
  let reason = "mount";
  let idle: Array<() => void> = [];
  return {
    get reason() {
      return reason;
    },
    async schedule(why) {
      if (why) reason = why;
      if (inFlight) {
        rerun = true;
        return;
      }
      inFlight = true;
      try {
        do {
          rerun = false;
          await read();
        } while (rerun && !isCancelled());
      } finally {
        inFlight = false;
        const waiting = idle;
        idle = [];
        for (const resolve of waiting) resolve();
      }
    },
    whenIdle() {
      return inFlight ? new Promise<void>(resolve => idle.push(resolve)) : Promise.resolve();
    },
    patchLanded() {
      if (!inFlight) return;
      rerun = true;
      // The trailing read's log line says what asked for it.
      reason = "patch-landed";
    },
  };
}
