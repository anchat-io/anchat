/**
 * The mailbox pull a `deposit` push asks for while the app is not in front
 * (Android).
 *
 * A `deposit` wake names nothing, so nothing can be composed natively: the ntfy
 * service starts the headless task `AnchatMailboxDeposit` (DepositWake,
 * AnchatMailboxTaskService), registered in the app's entry file, and the task
 * calls this. Two cases, by what is in the process:
 *
 *  - NO APP: the same pattern as the one-time prekey look
 *    (`runHeadlessPrekeyLook`). Restore the account this phone holds a stored
 *    session for, build its stack the way a cold start does and take it live AS
 *    A WAKE (`goLive("wake")`: the session bound, its admission held,
 *    nothing else started), wait for the app's gates (a member of its roster, its
 *    session bound), pull and open the mailbox ONCE by the wake's own way
 *    (`wakePull.ts`: the kept mailbox, once the records were listed here) — or,
 *    when that way is not open, release the admission and wait for the serving
 *    run as before — then end the wake profile (the rest of the start runs while
 *    the task lives), wait for the retry passes the pages asked for, and tear the
 *    stack down.
 *  - THE APP, BEHIND: its own stack is live but React Native stopped its timers
 *    when it left the front, so its socket closed and nothing reopens it (the wake reached the listener, the pull waited for a connection
 *    until the app was opened). The task is what runs the timers again; this has
 *    the live stack prove its connection (reconnecting if it must) and pull
 *    through it. Nothing is built and nothing is torn down.
 *
 * What the pull opens is told by the puller itself (`OpenedTeller`). Every way
 * out is one named outcome, logged once as `mailbox.headless_pull`. Never for
 * another account than the wake names, never a sign-in.
 */

import { logger } from "@/infrastructure/logger";

export interface HeadlessPullTarget {
  userId: string;
}

/** Android's 60 s headless budget, minus the stack's 10 s shutdown and 5 s of JS start. */
export const HEADLESS_PULL_BUDGET_MS = 45_000;

export type HeadlessPullOutcome =
  /** The app owns the stack but there is none to pull through yet (being built), or it was built meanwhile. */
  | "app_running"
  /** The app's stack is another account's, or this device does not serve it. */
  | "live_not_serving"
  /** The app's stack could not reach the server within the budget. */
  | "live_unreachable"
  /** Pulled and opened through the app's own stack. */
  | "pulled_live"
  | "already_running"
  | "no_stored_session"
  | "other_account"
  | "not_serving"
  | "session_unbound"
  | "yielded_to_app"
  /** The device serves the account but its mailbox was not registered within the budget. */
  | "no_mailbox"
  /** Pulled and opened; `posted` notifications (0 is a fact: nothing owed one). */
  | "pulled"
  /** The gates passed but the pull itself did not settle within the budget. */
  | "pull_timeout"
  | "failed";

export interface HeadlessPullReport {
  outcome: HeadlessPullOutcome;
  /** Notifications posted; null when the run did not pull (absent is never 0). */
  posted: number | null;
  detail: string | null;
}

export interface HeadlessPullInfra {
  standing: () => Promise<string>;
  whenSessionBound: (budgetMs: number) => Promise<"bound" | "app_wanted" | "deadline">;
  /** Resolve true once the mailbox is registered (served), false at `budgetMs`. */
  whenMailboxServing: (budgetMs: number) => Promise<boolean>;
  /**
   * The wake's own pull (`wakePull.ts`): `pulled`, or `serve_first` with nothing
   * pulled (the records not listed here, no kept mailbox, a binding the server lost).
   */
  wakePull: () => Promise<"pulled" | "serve_first">;
  /**
   * End the wake profile (`LocalFirstInfra.endWakeProfile`): the held admission released (the
   * serving run starts) and the whole live start run, answered.
   */
  endWakeProfile: () => Promise<void>;
  /** Send what the outbox holds due, within `budgetMs` (`OutboxFlusher.drainDue`). */
  drainOutbox: (budgetMs: number) => Promise<void>;
  /** Notifications the stack has posted so far (`OpenedTeller`): read before the gates. */
  posted: () => number;
  /** Pull and open; the puller posts what each page it commits is owed. */
  pull: () => Promise<void>;
  /** The retry passes the pull's pages asked for, settled (`WiredDelivery.passesSettled`). */
  passesSettled: () => Promise<void>;
  /** The late rings' notices the pull started, settled (`LocalFirstInfra.lateMissedNoticesSettled`). */
  lateNoticesSettled: () => Promise<void>;
}

/** The app's own stack, as a pull made beside it needs it. */
export interface HeadlessLiveStack {
  /** This device is a member of the account's roster and its mailbox is registered. */
  serving: () => boolean;
  /** True once the connection answered or was replaced and connected, false at `maxWaitMs`. */
  proveConnected: (maxWaitMs: number) => Promise<boolean>;
  posted: () => number;
  pull: () => Promise<void>;
  passesSettled: () => Promise<void>;
  lateNoticesSettled: () => Promise<void>;
}

export interface HeadlessPullDeps {
  appOwnsInfra: () => boolean;
  /** The app's stack for `userId`, or why there is none to pull through (named in the outcome). */
  liveStack: (userId: string) => HeadlessLiveStack | { absent: string };
  restoreAccount: () => Promise<
    { kind: "account"; userId: string } | { kind: "none"; why: string }
  >;
  withInfra: <T>(
    userId: string,
    work: (infra: HeadlessPullInfra) => Promise<T>,
  ) => Promise<{ ran: true; value: T } | { ran: false; why: "app_running" }>;
  now: () => number;
  budgetMs: number;
}

let inFlight = false;

/**
 * One pull, held to what is left of the run's budget. The pull is not stopped
 * (nothing can stop it); the run answers without it, and a failure it ends with
 * later is logged by name, never lost.
 */
async function pullWithin(
  pull: () => Promise<void>,
  budgetMs: number,
): Promise<"settled" | "timeout"> {
  const outcome = await within(pull, budgetMs);
  return outcome === "timeout" ? "timeout" : "settled";
}

/** `work`'s answer, or `timeout` at `budgetMs`; a late failure is said (see `pullWithin`). */
async function within<T>(work: () => Promise<T>, budgetMs: number): Promise<T | "timeout"> {
  const settled = work();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<"timeout">(resolve => {
    timer = setTimeout(() => resolve("timeout"), budgetMs);
  });
  try {
    const outcome = await Promise.race([settled, bound]);
    if (outcome === "timeout") {
      settled.catch(err =>
        logger.warn("mailbox.headless_pull_late_failure", {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
    return outcome;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A page files what it cannot judge without a door read (a sender's stale keys) for
 * a retry pass it does not wait for: the run waits for that pass, within its budget, and reads
 * `posted` after it — or the OS suspends the process before the pass opens and posts, and the
 * message is told only when the app is opened. A pass still running at the budget is said.
 * MUTATION: not waited for — the wake reports posted 0 and the message stays untold.
 */
const unsettled = (passes: "settled" | "timeout"): string | null =>
  passes === "timeout" ? "retry_pass_unsettled" : null;

/** The details of a live pull's report: what did not settle within the budget, or null. */
function details(passes: "settled" | "timeout", notices: "settled" | "timeout"): string | null {
  const notes = [unsettled(passes), notices === "timeout" ? "late_notices_unsettled" : null];
  const said = notes.filter((n): n is string => n !== null);
  return said.length > 0 ? said.join(",") : null;
}

type LiveAfterWake = "live" | "failed";

/**
 * The wake profile ended, and the whole start it runs, settled: `failed` is said by name here
 * (the post is done; the run reports it in its detail and does not drain an outbox that may not
 * have started), never thrown past the notification it follows.
 */
function liveAfterWake(infra: HeadlessPullInfra): Promise<LiveAfterWake> {
  return infra.endWakeProfile().then(
    () => "live" as const,
    err => {
      logger.warn("mailbox.headless_live_start_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      return "failed" as const;
    },
  );
}

export async function runHeadlessMailboxPull(
  target: HeadlessPullTarget,
  deps?: HeadlessPullDeps,
): Promise<HeadlessPullReport> {
  if (inFlight) return report(target, done("already_running"));
  inFlight = true;
  try {
    const real = deps ?? (await import("./headlessMailboxPullDeps")).headlessMailboxPullDeps();
    return report(target, await run(target, real));
  } catch (err) {
    return report(target, done("failed", err instanceof Error ? err.message : String(err)));
  } finally {
    inFlight = false;
  }
}

function report(target: HeadlessPullTarget, r: HeadlessPullReport): HeadlessPullReport {
  const fields = { outcome: r.outcome, posted: r.posted, detail: r.detail, userId: target.userId };
  if (r.outcome === "failed") logger.warn("mailbox.headless_pull", fields);
  else logger.info("mailbox.headless_pull", fields);
  return r;
}

const done = (outcome: HeadlessPullOutcome, detail: string | null = null): HeadlessPullReport => ({
  outcome,
  posted: null,
  detail,
});

async function run(
  target: HeadlessPullTarget,
  deps: HeadlessPullDeps,
): Promise<HeadlessPullReport> {
  const startedAt = deps.now();
  const remaining = () => Math.max(0, deps.budgetMs - (deps.now() - startedAt));
  if (deps.appOwnsInfra()) {
    const live = deps.liveStack(target.userId);
    if ("absent" in live) {
      return done(
        live.absent === "other-account" ? "live_not_serving" : "app_running",
        live.absent,
      );
    }
    if (!live.serving()) return done("live_not_serving", "not-serving");
    // MUTATION: pulled without the proof — behind, the socket is closed and no
    // timer reopens it; the pull waits out its request and the wake tells nothing.
    if (!(await live.proveConnected(remaining()))) return done("live_unreachable");
    const before = live.posted();
    // MUTATION: the pull unbounded — a pull that never settles holds the task to
    // the platform's kill and the wake reports nothing.
    if ((await pullWithin(() => live.pull(), remaining())) === "timeout")
      return done("pull_timeout");
    const passes = await pullWithin(() => live.passesSettled(), remaining());
    // A late ring the pull brought posts its notice only after the mailbox read (and its passes):
    // waited for while the task keeps JS running, or Android stops the timers it is bound by and
    // the call is told only at the next open.
    // MUTATION: not waited for — a ring missed while the app was behind is never told.
    const notices = await pullWithin(() => live.lateNoticesSettled(), remaining());
    return {
      outcome: "pulled_live",
      posted: live.posted() - before,
      detail: details(passes, notices),
    };
  }
  const account = await deps.restoreAccount();
  if (account.kind === "none") return done("no_stored_session", account.why);
  if (account.userId !== target.userId) return done("other_account");

  const ran = await deps.withInfra(target.userId, async (infra): Promise<HeadlessPullReport> => {
    // Before anything is pulled: the serving pull that registering starts opens
    // deposits too, and what it posts counts as this run's as well.
    const before = infra.posted();
    const standing = await infra.standing();
    if (standing !== "member") return done("not_serving", standing);
    const bound = await infra.whenSessionBound(remaining());
    if (bound === "app_wanted") return done("yielded_to_app");
    if (bound === "deadline") return done("session_unbound");
    // The wake's own way first: the kept mailbox, no serving run in front of it.
    // MUTATION: the serving run waited for — the records, the register, a serving pull and the
    //   whole retry pass stand between the push and the notification.
    const route = await within(() => infra.wakePull(), remaining());
    if (route === "timeout") return done("pull_timeout");
    let live: Promise<LiveAfterWake>;
    if (route === "serve_first") {
      // The serving run goes first (the records not listed here, no mailbox kept, a binding
      // the server lost): the held admission is released, and the run waited for as ever.
      live = liveAfterWake(infra);
      // MUTATION: pulled before the mailbox is registered — the pull reads nothing
      // ("unregistered") and the wake ends with nothing posted, said as success.
      if (!(await infra.whenMailboxServing(remaining()))) return done("no_mailbox");
      if ((await pullWithin(() => infra.pull(), remaining())) === "timeout")
        return done("pull_timeout");
    } else {
      // Posted: the rest of the start, while the task lives.
      // MUTATION: never ended — the receipts the pull queued wait for the next app start.
      live = liveAfterWake(infra);
    }
    // What the pull queued (the receipts of what it opened) is sent within the wake's budget,
    // AFTER the post: the whole start waited for — the stack is torn down when this run
    // answers, and an outbox not started yet drains nothing — then the outbox drained.
    // MUTATION: the start not waited for — the teardown stops the RPC at the start's first
    //   await, and the receipts wait for the next app start.
    const started = await within(() => live, remaining());
    if (started === "live") await pullWithin(() => infra.drainOutbox(remaining()), remaining());
    const passes = await pullWithin(() => infra.passesSettled(), remaining());
    // Before the stack goes: a late ring's notice waits for the pull's end, then posts.
    // MUTATION: not waited for — the teardown ends the wait and the post races the closed database.
    const notices = await pullWithin(() => infra.lateNoticesSettled(), remaining());
    const notes = [
      started === "failed"
        ? "live_start_failed"
        : started === "timeout"
          ? "live_start_unsettled"
          : null,
      unsettled(passes),
      notices === "timeout" ? "late_notices_unsettled" : null,
    ].filter((n): n is string => n !== null);
    return {
      outcome: "pulled",
      posted: infra.posted() - before,
      detail: notes.length > 0 ? notes.join(",") : null,
    };
  });
  return ran.ran ? ran.value : done("app_running");
}
