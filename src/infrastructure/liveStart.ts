/**
 * How a stack goes live, and the push wake's way to it.
 *
 * `goLive("full")` is the whole start (`startFull`, the composition root's). `goLive("wake")` is a
 * killed app's push wake: the device's admission is held (`DeviceMembership.holdAdmissions`) and
 * the session bound, nothing else — the wake pulls its mailbox and posts before the rest starts.
 * `endWakeProfile` releases the hold and runs the whole start; it answers that start, so a caller
 * that wants what the start sends (the outbox) can wait for it. A full `goLive` on a stack that
 * went live as a wake ends the wake profile (it never answers the wake's run as if the whole
 * start had happened).
 *
 * One live run at a time (`current`): a failed whole start is forgotten, so the next asks afresh,
 * and the stack's teardown waits for the run in progress.
 */

/** How a stack goes live (`LocalFirstInfra.goLive`): the whole start, or a push wake's. */
export type LiveProfile = "full" | "wake";

export interface LiveStartDeps {
  /** The stack is shutting down: nothing starts. */
  closing: () => boolean;
  /** Hold the admission's announcement; answers the release. */
  holdAdmissions: () => () => void;
  /** Bind the session to this device (from the kept pair when it can). */
  bindSession: () => void;
  /** The whole start. It undoes what it wired when it fails, and rejects. */
  startFull: () => Promise<void>;
}

export interface LiveStart {
  goLive: (profile?: LiveProfile) => Promise<void>;
  /** The wake has posted: release the hold and run the whole start, answered. */
  endWakeProfile: () => Promise<void>;
  /** The live run in progress or done, or null when the stack is not live (or its start failed). */
  current: () => Promise<void> | null;
}

export function makeLiveStart(deps: LiveStartDeps): LiveStart {
  let run: Promise<void> | null = null;
  let releaseHold: (() => void) | null = null;

  const full = (): Promise<void> => {
    const started: Promise<void> = deps.startFull().catch(err => {
      // Forgotten, so the next attempt starts afresh instead of being answered from this failure.
      if (run === started) run = null;
      throw err;
    });
    run = started;
    return started;
  };

  const endWakeProfile = (): Promise<void> => {
    const release = releaseHold;
    // Not a wake (or ended already): the live run as it stands.
    if (!release) return run ?? Promise.resolve();
    if (deps.closing()) return Promise.reject(new Error("the infra is shutting down"));
    releaseHold = null;
    release();
    return full();
  };

  const goLive = (profile: LiveProfile = "full"): Promise<void> => {
    // A stack that is closing does not start syncing; said, not skipped.
    if (deps.closing()) return Promise.reject(new Error("the infra is shutting down"));
    if (profile === "wake") {
      if (run) return run;
      // Held before anything can bind: the admission the binding makes waits for the post.
      // MUTATION: not held — the serving run, the reconciles and the looks start beside the
      //   wake's pull, on its socket and its write lane.
      releaseHold = deps.holdAdmissions();
      deps.bindSession();
      run = Promise.resolve();
      return run;
    }
    // MUTATION: the wake's run answered — a full start asked of a wake stack never starts the
    //   outbox, the sync engine or the serving run, and the hold is never released.
    if (releaseHold) return endWakeProfile();
    return run ?? full();
  };

  return { goLive, endWakeProfile, current: () => run };
}
