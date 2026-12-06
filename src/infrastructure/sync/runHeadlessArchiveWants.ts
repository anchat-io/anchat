/**
 * The wants-pending pass a holder's want wake asks for while the app is not in front
 * (Android).
 *
 * A device that joined an account asks for a public group's key; the server owes each holder
 * account a silent wake (`archive-want-push-handler`), the native side starts the headless task
 * `AnchatArchiveWants` (ArchiveWantsWake, AnchatArchiveWantsTaskService) and the task calls
 * this. The pass is the app's own (`answerPendingArchiveWants`, the same read and gated
 * reconcile every connect runs); what differs is only which stack runs it:
 *
 *  - THE APP, BEHIND: its live stack proves its connection (its timers were stopped), then runs
 *    the pass. Nothing built, nothing torn down. Outcomes `*_live`.
 *  - NO APP: the account this phone holds a stored session for is restored, a stack is built
 *    the way a cold start builds it, taken through the app's gates (a member of its roster, its
 *    session bound), the pass runs, the stack is torn down (`runHeadlessPrekeyLook`'s deps).
 *
 * It never signs anyone in, never builds a stack beside the app's, and never answers for
 * another account than the wake's. Every way out is one named outcome, logged once as
 * `archiveCrypto.headless_wants`.
 */

import { logger } from "@/infrastructure/logger";

/**
 * Android's headless budget is 60 s (ArchiveWantsWake.TASK_TIMEOUT_MS); the stack's shutdown
 * may take 10 s of it and the JS context's start 5 s: the work gets 45 s, as the prekey look's.
 */
export const HEADLESS_WANTS_BUDGET_MS = 45_000;

export type HeadlessWantsOutcome =
  /** The app owns the stack but it is not live yet: its own connect reads the wants. */
  | "app_running"
  /** The app's stack is another account's, or this device does not serve it. */
  | "live_not_serving"
  /** The app's stack could not reach the server within the budget. */
  | "live_unreachable"
  | "answered_live"
  | "none_waiting_live"
  /** Another run is in this process now; it covers this wake. */
  | "already_running"
  | "no_stored_session"
  | "other_account"
  | "no_device_identity"
  | "not_serving"
  | "session_unbound"
  | "yielded_to_app"
  | "answered"
  | "none_waiting"
  /** Something threw (the read could not be made, the stack failed). In the log line. */
  | "failed";

/** A stack the pass runs on, as the run needs it. */
export interface HeadlessWantsStack {
  /** Where this device stands on its roster (`member` is the only serving one). */
  standing: () => Promise<string>;
  /** The pass, its reconciles run to their end; null for a device with no identity. */
  answer: () => Promise<number | null>;
}

export interface HeadlessWantsLive extends HeadlessWantsStack {
  sessionBound: () => boolean;
  proveConnected: (maxWaitMs: number) => Promise<boolean>;
}

export interface HeadlessWantsBuilt extends HeadlessWantsStack {
  whenSessionBound: (budgetMs: number) => Promise<"bound" | "app_wanted" | "deadline">;
}

export interface HeadlessWantsDeps {
  appOwnsInfra: () => boolean;
  liveStack: (userId: string) => HeadlessWantsLive | { absent: string };
  restoreAccount: () => Promise<
    { kind: "account"; userId: string } | { kind: "none"; why: string }
  >;
  withInfra: <T>(
    userId: string,
    work: (stack: HeadlessWantsBuilt) => Promise<T>,
  ) => Promise<{ ran: true; value: T } | { ran: false; why: "app_running" }>;
  now: () => number;
  budgetMs: number;
}

export interface HeadlessWantsReport {
  outcome: HeadlessWantsOutcome;
  detail: string | null;
}

let inFlight = false;

export async function runHeadlessArchiveWants(
  target: { userId: string },
  deps?: HeadlessWantsDeps,
): Promise<HeadlessWantsReport> {
  if (inFlight) return report(target, done("already_running"));
  inFlight = true;
  try {
    const real = deps ?? (await import("./headlessArchiveWantsDeps")).headlessWantsDeps();
    return report(target, await run(target, real));
  } catch (err) {
    return report(target, done("failed", err instanceof Error ? err.message : String(err)));
  } finally {
    inFlight = false;
  }
}

const done = (outcome: HeadlessWantsOutcome, detail: string | null = null) => ({ outcome, detail });

function report(target: { userId: string }, r: HeadlessWantsReport): HeadlessWantsReport {
  const fields = { outcome: r.outcome, detail: r.detail, userId: target.userId };
  if (r.outcome === "failed") logger.warn("archiveCrypto.headless_wants", fields);
  else logger.info("archiveCrypto.headless_wants", fields);
  return r;
}

async function answerOn(
  stack: HeadlessWantsStack,
  ends: { answered: HeadlessWantsOutcome; none: HeadlessWantsOutcome },
): Promise<HeadlessWantsReport> {
  const answered = await stack.answer();
  if (answered === null) return done("no_device_identity");
  return answered > 0 ? done(ends.answered, `${answered} conversations`) : done(ends.none);
}

async function run(
  target: { userId: string },
  deps: HeadlessWantsDeps,
): Promise<HeadlessWantsReport> {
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
    const standing = await live.standing();
    if (standing !== "member") return done("live_not_serving", standing);
    if (!live.sessionBound()) return done("live_not_serving", "session-unbound");
    // MUTATION: the pass without the proof — behind, the socket is closed and nothing reopens it.
    if (!(await live.proveConnected(remaining()))) return done("live_unreachable");
    return answerOn(live, { answered: "answered_live", none: "none_waiting_live" });
  }

  const account = await deps.restoreAccount();
  if (account.kind === "none") return done("no_stored_session", account.why);
  if (account.userId !== target.userId) return done("other_account");

  const ran = await deps.withInfra(target.userId, async stack => {
    const standing = await stack.standing();
    if (standing !== "member") return done("not_serving", standing);
    const bound = await stack.whenSessionBound(remaining());
    if (bound === "app_wanted") return done("yielded_to_app");
    if (bound === "deadline") return done("session_unbound");
    return answerOn(stack, { answered: "answered", none: "none_waiting" });
  });
  return ran.ran ? ran.value : done("app_running");
}
