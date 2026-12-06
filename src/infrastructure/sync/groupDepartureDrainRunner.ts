/**
 * When the departure drain runs, and what it says.
 *
 * The drain (`drainGroupDepartures`) is asked on every settled sync, which on a
 * busy phone is dozens of times a minute. A debt that rests until its
 * `next_check_at` — the first signer's hour, a five-minute retry — used to cost
 * each of those passes a seed read from the keychain and a log line saying
 * "not-yet", and nothing else happened: the only fact a resting debt waits for
 * is a TIME, and no settle moves it.
 *
 * So the time is what wakes it. Every pass hands back the earliest instant a
 * debt still standing falls due (`nextCheckAt`), and this runner keeps ONE timer
 * at it: replaced by every pass (the owed set changes only through passes and
 * the settles that follow an apply, each of which runs one), cleared when
 * nothing waits on a time, and stopped with the stack. The settle-triggered
 * passes stay — a departure applied, a link of ours landing are facts a settle
 * brings — and cost nothing now while no debt is due: the drain decides that
 * before it reaches for the seed.
 *
 * Single-flight, as before: a settle and the timer can ask at once, and two
 * passes over one group would race two links for one position.
 */

import {
  DEPARTURE_FALLBACK_MS,
  type DrainGroupDeparturesResult,
} from "@/core/use-cases/groupState/drainGroupDepartures";
import { logger } from "@/infrastructure/logger";

/**
 * The longest the wake is set for. No deferral the drain writes is longer than
 * the first signer's hour (`DEPARTURE_FALLBACK_MS`), so a later `next_check_at`
 * can only be a row written under a clock that has since moved: woken at the
 * bound, the pass finds it not due and sets the wake again — a debt is never
 * parked past an hour by a bad clock.
 */
export const DEPARTURE_WAKE_MAX_MS = DEPARTURE_FALLBACK_MS;
/**
 * The shortest. A due time already past (the pass and the timer straddling it)
 * runs at once in effect, and never as a tight loop of zero-delay timers.
 */
export const DEPARTURE_WAKE_MIN_MS = 1_000;

interface Timers {
  set: (fn: () => void, ms: number) => unknown;
  clear: (handle: unknown) => void;
}

export interface GroupDepartureDrainRunnerDeps {
  /** One pass of the drain; null when there is no account to drain for. */
  pass: () => Promise<DrainGroupDeparturesResult | null>;
  /** What a pass that ran owes the rest of the stack (the chain it moved is stale). */
  onDrained: (result: DrainGroupDeparturesResult) => void;
  /** Starts the timer's pass as a job of the stack, awaited at shutdown. */
  startJob: (label: string, work: () => Promise<void>) => void;
  nowMs: () => number;
  timers?: Timers;
}

const realTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Whether a pass is worth a line: something was proposed or paid, or a debt
 * waits for a reason other than its time. "not-yet" alone is the resting state
 * and says nothing new.
 */
export function departureDrainWorthSaying(result: DrainGroupDeparturesResult): boolean {
  return (
    result.proposed.length > 0 ||
    result.paid.length > 0 ||
    result.waiting.some(w => w.outcome !== "not-yet")
  );
}

export class GroupDepartureDrainRunner {
  private inFlight: Promise<void> | null = null;
  private timer: unknown = null;
  private stopped = false;
  private readonly timers: Timers;

  constructor(private readonly deps: GroupDepartureDrainRunnerDeps) {
    this.timers = deps.timers ?? realTimers;
  }

  /** One pass, or the one already running. */
  run(): Promise<void> {
    this.inFlight ??= this.passOnce().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  /** The stack is closing: no wake from here on. */
  stop(): void {
    this.stopped = true;
    this.disarm();
  }

  private async passOnce(): Promise<void> {
    const result = await this.deps.pass();
    this.arm(result?.nextCheckAt ?? null);
    if (!result) return;
    this.deps.onDrained(result);
    if (!departureDrainWorthSaying(result)) return;
    // Counts and categories only: who left a group is not for the log.
    logger.info("groupState.departures_drained", {
      proposed: result.proposed.length,
      paid: result.paid.map(p => p.by).join(","),
      waiting: result.waiting.map(w => w.outcome).join(","),
    });
  }

  private arm(atIso: string | null): void {
    this.disarm();
    if (this.stopped || atIso === null) return;
    const at = Date.parse(atIso);
    if (Number.isNaN(at)) {
      throw new Error(`the departure drain named a due time it cannot read: ${atIso}`);
    }
    const delay = Math.min(
      DEPARTURE_WAKE_MAX_MS,
      Math.max(DEPARTURE_WAKE_MIN_MS, at - this.deps.nowMs()),
    );
    this.timer = this.timers.set(() => {
      this.timer = null;
      if (this.stopped) return;
      this.deps.startJob("groupState.departure_drain_due", () => this.run());
    }, delay);
  }

  private disarm(): void {
    if (this.timer === null) return;
    this.timers.clear(this.timer);
    this.timer = null;
  }
}
