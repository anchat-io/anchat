/**
 * The work a history vault's opening asks for that is not what the screen shows: the drain
 * (`historyDrain.ts`), the deliveries and sends that waited for the vault, the owed own copies,
 * the thumbnails, the group log's and the account signature's owed work.
 *
 * WHY IT WAITS. The vault closes whenever the app leaves the foreground, so it opens at every
 * return, at the same moment the return's own work starts (the reconnect, the catch-up, the
 * presence, the profile). Each of these jobs is small, but all of them started at the opening
 * queued their turns on the account's one write lane at once, behind the return's, and the rows
 * on screen were read and drawn behind all of it: a Pixel measured an empty drain at 5 s and a
 * one-row read held 3.5 s, the screen not answering meanwhile.
 *
 * So the screen goes first. The screens hear the opening at once (`HISTORY_UNLOCKED`) and read
 * the rows they show; the work here starts `REOPEN_SETTLE_MS` later, ONE JOB AT A TIME: the next
 * starts when the one before it has settled, or after `REOPEN_JOB_SLICE_MS` if it waits on the
 * network, with a timer turn between them so the screen can draw. What it holds of the lane at
 * any moment is one job's worth.
 *
 * NOTHING OF THE VAULT CHANGES. It closes at a lock or when the app leaves exactly as before,
 * its keys zeroed and its text dropped; a job whose vault closed before it started does not run
 * (every job here runs again at the next opening, which is when it can do anything). The same
 * job asked again before it ran is one job.
 */

import { logger } from "@/infrastructure/logger";

/** How long the screen's own reads at the opening (the rows on screen, the list) go first. */
export const REOPEN_SETTLE_MS = 250;

/** A job not settled by then lets the next one start: it is waiting on the network, not the lane. */
export const REOPEN_JOB_SLICE_MS = 100;

/**
 * `first`: what the person waits on (the drain, deliveries and sends that waited for the vault);
 * `later`: the account's own upkeep.
 */
export type ReopenPriority = "first" | "later";

interface ReopenJob {
  label: string;
  run: () => unknown;
  stillOpen: () => boolean;
  priority: ReopenPriority;
  queuedAt: number;
}

const queue: ReopenJob[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;
let running = false;
/** Timers of this module not fired or cleared yet. */
const timersHeld = new Set<ReturnType<typeof setTimeout>>();

function after(ms: number, fn: () => void): ReturnType<typeof setTimeout> {
  const t = setTimeout(() => {
    timersHeld.delete(t);
    fn();
  }, ms);
  timersHeld.add(t);
  return t;
}

function cancel(t: ReturnType<typeof setTimeout>): void {
  clearTimeout(t);
  timersHeld.delete(t);
}

/**
 * Run `run` after the opening's screen reads, one job at a time, if `stillOpen()` holds when its
 * turn comes. `run` is the job's identity: the same function asked again before it started is
 * one job.
 */
export function afterHistoryReopen(
  label: string,
  stillOpen: () => boolean,
  run: () => unknown,
  priority: ReopenPriority = "later",
): void {
  const at = queue.findIndex(job => job.run === run);
  if (at >= 0) queue.splice(at, 1);
  const job: ReopenJob = { label, run, stillOpen, priority, queuedAt: Date.now() };
  if (priority === "first") {
    let i = 0;
    while (i < queue.length && queue[i].priority === "first") i += 1;
    queue.splice(i, 0, job);
  } else {
    queue.push(job);
  }
  if (!running && timer === null) timer = after(REOPEN_SETTLE_MS, () => void runQueue());
}

/** The jobs not started yet: for the specs. */
export function reopenWorkQueued(): number {
  return queue.length;
}

/** The timers this module holds now: for the specs that count the timers of others. */
export function reopenTimersHeld(): number {
  return timersHeld.size;
}

/** Forget every job not started and every timer (a spec's reset). */
export function clearReopenWork(): void {
  queue.length = 0;
  for (const t of [...timersHeld]) cancel(t);
  timer = null;
  running = false;
}

function nextTimerTurn(ms: number): { done: Promise<void>; cancel: () => void } {
  let t: ReturnType<typeof setTimeout> | null = null;
  const done = new Promise<void>(resolve => {
    t = after(ms, resolve);
  });
  return { done, cancel: () => t !== null && cancel(t) };
}

async function runQueue(): Promise<void> {
  timer = null;
  running = true;
  const startedAt = Date.now();
  // Per job: how long it waited from its ask, and how long it ran before the next one started
  // (null: still running then, on the network).
  const ran: [string, number, number | null][] = [];
  let skipped = 0;
  try {
    for (let job = queue.shift(); job; job = queue.shift()) {
      if (!job.stillOpen()) {
        skipped += 1;
        continue;
      }
      const started = Date.now();
      let settledMs: number | null = null;
      const { label, run } = job;
      const work = Promise.resolve()
        .then(run)
        .catch(err =>
          logger.error("atrest.reopen_job_failed", {
            label,
            message: (err as Error)?.message ?? String(err),
          }),
        )
        .finally(() => {
          settledMs = Date.now() - started;
        });
      const slice = nextTimerTurn(REOPEN_JOB_SLICE_MS);
      await Promise.race([work, slice.done]);
      slice.cancel();
      ran.push([label, started - job.queuedAt, settledMs]);
      // A timer turn between two jobs: a frame the screen can draw.
      await nextTimerTurn(0).done;
    }
  } finally {
    running = false;
  }
  if (ran.length > 0 || skipped > 0) {
    logger.info("atrest.reopen_work", { jobs: ran, skipped, ms: Date.now() - startedAt });
  }
}
