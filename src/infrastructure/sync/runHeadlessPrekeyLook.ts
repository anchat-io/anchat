/**
 * The one-time prekey look a low-pool push asks for while the app is not in
 * front (Android).
 *
 * The server tells a device its pool ran low with a push. The ntfy foreground
 * service that receives it lives in the app's process, but with the app not in
 * front nothing looks: with no JavaScript running nothing connects, and with the
 * app alive behind React Native has stopped its timers, so its socket closed and
 * nothing reopens it (on the deposit wake: the wake reached
 * the live listener and the work waited for a connection until the app was
 * opened). The service starts the headless task `AnchatPrekeysLow`
 * (PrekeysLowWake, AnchatPrekeysLowTaskService), registered in the app's entry
 * file, and the task calls this. Two cases, by what is in the process:
 *
 *  - NO APP: a stack is built for the look and torn down (below).
 *  - THE APP, BEHIND: its own stack is live. The task is what runs the timers
 *    again; this has the live stack prove its connection (reconnecting if it
 *    must), then asks its keeper for the same ONE look and waits for the same
 *    drain. Nothing is built and nothing is torn down. Its outcomes are named
 *    apart (`live_*`, `*_live`): which stack looked is a fact a device test reads.
 *
 * WHAT IT DOES WITH NO APP: restores the account this phone has a stored session for, builds
 * that account's stack the way a cold start does, waits for the same gates the
 * app waits for (live; a member of its roster; its session bound), asks the
 * keeper for ONE look, waits for what the look queued to reach the server, and
 * tears the stack down. Every way out is a named outcome, logged once as
 * `opk.headless_look` — a run that did nothing says why.
 *
 * WHAT IT NEVER DOES:
 *  - build a stack beside the app's. If the process already has the app's infra,
 *    the look goes through it or is not made (`app_running` while it is not live
 *    yet: its own connect looks); if the app asks for one while this holds the
 *    chain, this lets go (`yielded_to_app`);
 *  - look at another account than the one the wake names, or sign anyone in. The
 *    session is the one `authStore` restores from storage, and the refresh it
 *    needs is the stored refresh token's (tier 1); a wallet that would have to
 *    sign is not here, and its absence is `no_stored_session`, not a login;
 *  - act for a device that does not act for its account (`not_serving`): the same
 *    fact `useDeviceServing` gates on — live, a member of the roster, session bound;
 *  - look for another device of the account (`other_device`): the push reaches all
 *    of an account's Android devices and names the one whose pool ran low.
 *
 * THE BUDGET. Android ends a headless task at `TASK_TIMEOUT_MS` (60 s) whatever
 * it is doing, and the stack's own shutdown can take up to 10 s (`IDLE_BUDGET_MS`).
 * The work gets what is left of 60 s after that, so the stack is down before
 * Android cuts the process: 45 s from the moment the run starts. Waits are
 * bounded by that fact, not by guesses.
 */

import { logger } from "@/infrastructure/logger";
import type { OneTimePrekeyLookOutcome } from "@/infrastructure/sync/OneTimePrekeyKeeper";

/** What the push names: whose pool, on which device. */
export interface HeadlessLookTarget {
  userId: string;
  deviceId: string;
}

/**
 * How long the work may take, from the start of the run. Android's headless
 * budget is 60 s (PrekeysLowWake.TASK_TIMEOUT_MS, Kotlin); the stack's shutdown
 * may take 10 s of that (`IDLE_BUDGET_MS`, infraLifetime.ts); 60 − 10 = 50, and
 * 5 s go to starting the JS context, which the task's clock includes.
 */
export const HEADLESS_LOOK_BUDGET_MS = 45_000;

/** Every way a headless look ends. One name each; none is "nothing happened". */
export type HeadlessLookOutcome =
  /** The app owns the stack but there is none to look through yet (being built), or it was built meanwhile: its own connect looks. */
  | "app_running"
  /** The app's stack is another account's, or this device does not serve it (the detail says which). */
  | "live_not_serving"
  /** The app's stack could not reach the server within the budget. */
  | "live_unreachable"
  /** `skipped`, `count_unknown`, `pool_ok`, `published`, `queued` (below), through the app's own stack. */
  | "skipped_live"
  | "count_unknown_live"
  | "pool_ok_live"
  | "published_live"
  | "queued_live"
  /** Another headless look is in this process now; it covers this wake. */
  | "already_running"
  /** No authenticated session is stored on this phone for the named account (none, or a refresh token missing). */
  | "no_stored_session"
  /** The phone's stored session is another account's. */
  | "other_account"
  /** The wake names another device of this account. */
  | "other_device"
  /** This install has no device identity to look for. */
  | "no_device_identity"
  /** This device is not a member of its roster. */
  | "not_serving"
  /** A member whose session the server did not bind within the budget (offline, refused). */
  | "session_unbound"
  /** The app asked for its own infra while this waited; it let go. */
  | "yielded_to_app"
  /** The keeper did not look (it says why: not acting, no identity). */
  | "skipped"
  /** The server could not be asked, or answered with something other than two whole numbers. */
  | "count_unknown"
  /** The server's count needed no top-up and nothing of ours was waiting to be sent. */
  | "pool_ok"
  /** Keys were drawn (or were queued) and the server has acknowledged every one. */
  | "published"
  /** Keys were drawn and are queued, but the server has not acknowledged them all; the outbox keeps them. */
  | "queued"
  /** Something threw. The error is in the log line. */
  | "failed";

export interface HeadlessLookReport {
  outcome: HeadlessLookOutcome;
  /**
   * One-time keys the server acknowledged in this run; null when the run
   * published none (a field that can be absent is never 0).
   */
  published: number | null;
  /** Why, for the outcomes that have a reason a person would ask for. */
  detail: string | null;
}

/** A device's standing on its roster, as far as this run needs it. */
type StandingKind = "member" | string;

/** How the wait for the session binding ended. */
type BoundWait = "bound" | "app_wanted" | "deadline";

/** What the run needs of the account's stack. */
export interface HeadlessLookInfra {
  /** This install's device id, from its identity row; null when it has none. */
  deviceId: () => Promise<string | null>;
  /** Where this device stands on its roster (`kind` "member" is the only serving one). */
  standing: () => Promise<StandingKind>;
  /** Resolve when the session is bound to this device, the app asks for the chain, or `budgetMs` passes. */
  whenSessionBound: (budgetMs: number) => Promise<BoundWait>;
  /** The keeper's look, awaited. */
  look: () => Promise<OneTimePrekeyLookOutcome>;
  /** Send what is due and wait until nothing is, for at most `budgetMs`. */
  drain: (budgetMs: number) => Promise<void>;
  /** One-time keys queued and not yet acknowledged. */
  unsettledKeys: () => Promise<{ msg: number; call: number }>;
}

/**
 * The app's own stack, as a look made beside it needs it. No wait for the
 * session: a stack that never bound one is not serving, and the app's own
 * connect binds and looks.
 */
export interface HeadlessLiveLook extends Pick<
  HeadlessLookInfra,
  "deviceId" | "standing" | "look" | "drain" | "unsettledKeys"
> {
  /** The session was bound to this device in this process (`useDeviceServing`'s fact). */
  sessionBound: () => boolean;
  /** True once the connection answered or was replaced and connected, false at `maxWaitMs`. */
  proveConnected: (maxWaitMs: number) => Promise<boolean>;
}

export interface HeadlessLookDeps {
  /** The process has an infra for the app, or the app wants one. */
  appOwnsInfra: () => boolean;
  /** The app's stack for `userId`, or why there is none to look through (named in the outcome). */
  liveStack: (userId: string) => HeadlessLiveLook | { absent: string };
  /**
   * Restore the account this phone holds a stored session for. `none` carries
   * why. Reads the registry and the stored refresh token; signs nobody in.
   */
  restoreAccount: () => Promise<
    { kind: "account"; userId: string } | { kind: "none"; why: string }
  >;
  /**
   * Build the account's stack, take it through the app's gates, run `work`, tear
   * it down. `ran: false` when the app got there first.
   */
  withInfra: <T>(
    userId: string,
    work: (infra: HeadlessLookInfra) => Promise<T>,
  ) => Promise<{ ran: true; value: T } | { ran: false; why: "app_running" }>;
  now: () => number;
  budgetMs: number;
}

/** One at a time in a process: a wake that arrives during a run is covered by it. */
let inFlight = false;

/**
 * The headless task's one call. `deps` is the app's real stack, session and gates
 * unless a spec passes fakes; it is fetched here, not at the top of the module, so
 * the task's entry registration costs the bundle nothing until a wake arrives.
 */
export async function runHeadlessPrekeyLook(
  target: HeadlessLookTarget,
  deps?: HeadlessLookDeps,
): Promise<HeadlessLookReport> {
  if (inFlight)
    return report(target, { outcome: "already_running", published: null, detail: null });
  inFlight = true;
  try {
    const real = deps ?? (await import("./headlessPrekeyLookDeps")).headlessLookDeps();
    return report(target, await run(target, real));
  } catch (err) {
    return report(target, {
      outcome: "failed",
      published: null,
      detail: err instanceof Error ? err.message : String(err),
    });
  } finally {
    inFlight = false;
  }
}

/** The one line a headless look leaves, whatever it came to. */
function report(target: HeadlessLookTarget, r: HeadlessLookReport): HeadlessLookReport {
  const fields = {
    outcome: r.outcome,
    published: r.published,
    detail: r.detail,
    userId: target.userId,
    deviceId: target.deviceId,
  };
  if (r.outcome === "failed") logger.warn("opk.headless_look", fields);
  else logger.info("opk.headless_look", fields);
  return r;
}

const done = (outcome: HeadlessLookOutcome, detail: string | null = null): HeadlessLookReport => ({
  outcome,
  published: null,
  detail,
});

/** The names of a look's ends, by the stack that made it. */
const LOOK_ENDS = {
  temporary: {
    skipped: "skipped",
    count_unknown: "count_unknown",
    pool_ok: "pool_ok",
    published: "published",
    queued: "queued",
  },
  live: {
    skipped: "skipped_live",
    count_unknown: "count_unknown_live",
    pool_ok: "pool_ok_live",
    published: "published_live",
    queued: "queued_live",
  },
} as const satisfies Record<string, Record<string, HeadlessLookOutcome>>;

async function run(
  target: HeadlessLookTarget,
  deps: HeadlessLookDeps,
): Promise<HeadlessLookReport> {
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
    const deviceId = await live.deviceId();
    if (deviceId === null) return done("no_device_identity");
    if (deviceId !== target.deviceId) return done("other_device");
    const standing = await live.standing();
    if (standing !== "member") return done("live_not_serving", standing);
    if (!live.sessionBound()) return done("live_not_serving", "session-unbound");
    // MUTATION: looked without the proof — behind, the socket is closed and no
    // timer reopens it; the count cannot be asked (`count_unknown_live`) and the
    // pool stays low until the app is opened.
    if (!(await live.proveConnected(remaining()))) return done("live_unreachable");
    return lookAndDrain(live, remaining, LOOK_ENDS.live);
  }

  const account = await deps.restoreAccount();
  if (account.kind === "none") return done("no_stored_session", account.why);
  if (account.userId !== target.userId) return done("other_account");

  const ran = await deps.withInfra(target.userId, async (infra): Promise<HeadlessLookReport> => {
    const deviceId = await infra.deviceId();
    if (deviceId === null) return done("no_device_identity");
    if (deviceId !== target.deviceId) return done("other_device");

    // The app's gates: live (the infra went live to get here), a member of its
    // roster, and its session bound. Told apart: a device that is not a member
    // will not become one by waiting; one that is yet unbound may.
    const standing = await infra.standing();
    if (standing !== "member") return done("not_serving", standing);
    const bound = await infra.whenSessionBound(remaining());
    if (bound === "app_wanted") return done("yielded_to_app");
    if (bound === "deadline") return done("session_unbound");

    return lookAndDrain(infra, remaining, LOOK_ENDS.temporary);
  });

  return ran.ran ? ran.value : done("app_running");
}

/**
 * The one look and the wait for what it queued — the same on either stack; only
 * the names of its ends say which one made it.
 */
async function lookAndDrain(
  stack: Pick<HeadlessLookInfra, "look" | "drain" | "unsettledKeys">,
  remaining: () => number,
  ends: (typeof LOOK_ENDS)[keyof typeof LOOK_ENDS],
): Promise<HeadlessLookReport> {
  const looked = await stack.look();
  if (looked.kind === "stopped") return done("failed", "the stack closed during the look");
  if (looked.kind === "skipped") return done(ends.skipped, looked.reason);
  if (looked.result.server === "unknown") {
    return done(ends.count_unknown, looked.result.detail ?? null);
  }

  // What this look drew, plus what was already queued and waiting to be sent:
  // either way those keys are the pool's refill, and none of it counts until
  // the server has acknowledged it. The outbox sends; this waits for it.
  const keys = looked.result.pools.reduce(
    (n, p) => n + p.inFlight + p.batches.reduce((m, b) => m + b, 0),
    0,
  );
  if (keys === 0) return done(ends.pool_ok);
  await stack.drain(remaining());
  const left = await stack.unsettledKeys();
  const unsent = left.msg + left.call;
  if (unsent > 0) return done(ends.queued, `${unsent} keys not yet acknowledged`);
  return { outcome: ends.published, published: keys, detail: null };
}
