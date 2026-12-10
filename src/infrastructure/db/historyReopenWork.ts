/**
 * The work a history vault's opening runs because something is OWED to it, never because it
 * opened: the drain (`historyDrain.ts`), the deliveries and sends that met the closed vault, the
 * thumbnails it could not read, the owed own copies, the group log's and the account signature's
 * owed work.
 *
 * WHY. The vault opens at every return to the app and every screen-on. Everything that used to be
 * wired to "the phone was unlocked" ran each time, whether or not anything was owed, on top of
 * the return's own reconnect and catch-up and the screen's reads: the return froze for seconds.
 *
 * ARMED BY THE REFUSAL. Each job is registered once (`registerReopenJob`) and ARMED by the
 * refusal that created its debt (`armReopenJob`: a send that met the lock, a kept event parked
 * for it, a signer that met it). An opening runs the armed jobs, and only those, one after
 * another in their order, each awaited to its own settle: no timers, no slices. A job is disarmed
 * as it starts; a refusal during its run arms it again for the next opening. A job whose debt
 * may outlive the process (rows in the database) is registered armed: the first opening of the
 * process runs it once. The drain is armed by its own question (`owed`: was anything sealed to
 * the inbox since the last drain).
 *
 * An opening with nothing owed starts no job and takes no turn on the write lane. The screens
 * hear the opening on their own (`HISTORY_UNLOCKED`) and read what they show.
 */

import { logger } from "@/infrastructure/logger";

/** Every job's name: the refusal sites arm it by this name, the composition root registers it. */
export const REOPEN_JOBS = {
  /** The outbox's rows that met the closed vault (`HISTORY_LOCKED_REASON`), released. */
  historyWaits: "outbox_history_waits",
  /** The delivery pipeline's kept events that met it, due again (`historyUnlocked`). */
  keptDeliveries: "delivery_kept_events",
  /** The thumbnails a closed vault could not read. */
  thumbnails: "thumbnails_awaiting_unlock",
  /** The sender's own copies owed while the vault was closed (`owedOwnCopies.ts`). */
  owedOwnCopies: "owed_own_copies",
  /** What the group log could not open or sign (`GroupLogRuntime.afterUnlock`). */
  groupLog: "glog_after_unlock",
  /** The account signature's owed work. */
  groupRekeys: "group_rekeys_owed",
  groupDepartures: "group_departures_owed",
  rosterRebuilds: "roster_rebuilds_owed",
  sessionEnds: "session_ends_owed",
} as const;

export interface ReopenJobSpec {
  /** The work, awaited to its settle before the next job starts. */
  run: () => unknown;
  /** Whether its vault is open now: a closed one leaves the job armed for the next opening. */
  stillOpen: () => boolean;
  /** Registered armed: its debt may come from an earlier process. */
  armed?: boolean;
  /** Its own question instead of the arming (the drain's). */
  owed?: () => boolean;
  /** Ahead of every other job (the drain: nothing it re-seals is unreadable meanwhile). */
  first?: boolean;
}

interface Job extends ReopenJobSpec {
  label: string;
  armed: boolean;
}

const jobs: Job[] = [];
/** Armed before their job was registered (a refusal before the stack's wiring). */
const armedEarly = new Set<string>();
let running: Promise<void> | null = null;
let runAgain = false;

/**
 * Register the job `label` (one per name: a second replaces the first). Returns the unregister.
 * Registered armed while its vault is open: it runs now, as an opening would run it.
 */
export function registerReopenJob(label: string, spec: ReopenJobSpec): () => void {
  unregister(label);
  const job: Job = {
    ...spec,
    label,
    armed: spec.armed === true || armedEarly.delete(label),
  };
  if (spec.first) jobs.unshift(job);
  else jobs.push(job);
  if (isOwed(job) && job.stillOpen()) void runArmedReopenJobs();
  return () => {
    if (jobs.includes(job)) jobs.splice(jobs.indexOf(job), 1);
  };
}

function unregister(label: string): void {
  const at = jobs.findIndex(j => j.label === label);
  if (at >= 0) jobs.splice(at, 1);
}

/** The refusal that creates `label`'s debt: the next opening runs it. */
export function armReopenJob(label: string): void {
  const job = jobs.find(j => j.label === label);
  if (job) job.armed = true;
  else armedEarly.add(label);
}

function isOwed(job: Job): boolean {
  return job.owed ? job.owed() : job.armed;
}

/**
 * A vault opened: the armed jobs run, in their order, each awaited. Single flight: an opening
 * heard while they run runs them again after. Settles when they have.
 */
export function runArmedReopenJobs(): Promise<void> {
  if (running) {
    runAgain = true;
    return running;
  }
  const run = (async () => {
    do {
      runAgain = false;
      await runOnce();
    } while (runAgain);
  })().finally(() => {
    running = null;
  });
  running = run;
  return run;
}

async function runOnce(): Promise<void> {
  const startedAt = Date.now();
  // Per job: how long it ran.
  const ran: [string, number][] = [];
  for (const job of [...jobs]) {
    if (!jobs.includes(job) || !isOwed(job) || !job.stillOpen()) continue;
    // Disarmed as it starts: a refusal during its run arms it again.
    job.armed = false;
    const started = Date.now();
    try {
      await job.run();
    } catch (err) {
      logger.error("atrest.reopen_job_failed", {
        label: job.label,
        message: (err as Error)?.message ?? String(err),
      });
    }
    ran.push([job.label, Date.now() - started]);
  }
  if (ran.length > 0) logger.info("atrest.reopen_work", { jobs: ran, ms: Date.now() - startedAt });
}

/** The jobs armed now, by name: for the specs. */
export function armedReopenJobs(): string[] {
  return jobs.filter(isOwed).map(j => j.label);
}

/** Forget every job and every arming (a spec's reset). */
export function clearReopenWork(): void {
  jobs.length = 0;
  armedEarly.clear();
  runAgain = false;
}
