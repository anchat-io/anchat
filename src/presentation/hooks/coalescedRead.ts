/**
 * Coalesces a read that many events ask for (the header's waiting count): a burst
 * of 50 settles is a few reads, not 50. The first ask reads at once; asks that come while a
 * read waits or runs are folded into ONE more read, `waitMs` after the previous one began, so
 * there is at most one read per `waitMs` while events keep coming, and always a read that
 * began after the last event (it sees everything that event committed).
 */

export interface CoalescedRead {
  /** An event happened: read again, coalesced. */
  ask(): void;
  /** Stop: nothing more is read. */
  stop(): void;
}

export function coalescedRead(
  read: () => Promise<void>,
  waitMs: number,
  timers: {
    setTimeout: (fn: () => void, ms: number) => unknown;
    clearTimeout: (t: unknown) => void;
  } = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: t => clearTimeout(t as never) },
): CoalescedRead {
  let running = false;
  let owed = false;
  let timer: unknown = null;
  let lastStart = -Infinity;
  let stopped = false;

  const start = () => {
    if (stopped) return;
    timer = null;
    owed = false;
    running = true;
    lastStart = Date.now();
    // `read` handles its own failure (the caller logs it); either way the next read may run.
    const done = () => {
      running = false;
      if (owed) schedule();
    };
    read().then(done, done);
  };

  const schedule = () => {
    if (stopped || timer !== null || running) return;
    const wait = Math.max(0, lastStart + waitMs - Date.now());
    if (wait === 0) start();
    else timer = timers.setTimeout(start, wait);
  };

  return {
    ask() {
      if (stopped) return;
      owed = true;
      schedule();
    },
    stop() {
      stopped = true;
      if (timer !== null) timers.clearTimeout(timer);
      timer = null;
    },
  };
}
