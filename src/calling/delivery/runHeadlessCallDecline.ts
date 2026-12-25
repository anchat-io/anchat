/**
 * A Decline pressed on Android's incoming-call notification, sent from its own headless task.
 *
 * A ring starts no JavaScript, and React Native stops JS timers while the app is behind and no
 * headless task runs: the decline's reconnect and pull waited until something else woke the app
 * (half a minute and more), and with the app killed nothing sent it. The native
 * receiver writes the decline to its ledger (`CallDeclineLedger.kt`) and starts the task
 * `AnchatCallDecline` (`AnchatCallDeclineTaskService`), registered in the app's entry file, which
 * calls this — the Android twin of the background time iOS holds around a CallKit decline. Two
 * cases, by what is in the process:
 *
 *  - THE APP IN THE PROCESS (its stack built, being built, or another account's): the app's own
 *    decline runs AT ONCE (`declineFromNotification`: the manager rejects a seated call, or
 *    records the decline and asks for the pull that opens the ring; with no manager yet it holds
 *    it) — a call seated and ringing never waits on the network to stop. Beside it, the live
 *    stack's socket is proven (`proveAlive`, started first: behind, the socket is usually closed
 *    and no timer reopens it), and the run waits for the decline to reach the caller as iOS does
 *    (`settleWhenDelivered`), settling the ledger's entry then. Not delivered in the budget: the
 *    entry stays.
 *  - NO APP: the account this phone holds a stored session for (never a sign-in, never another
 *    account than the ring's) is built the way a push wake builds it (`goLive("wake")`: no
 *    presence, nothing else started), and the stack's call judge answers the declined ring as it
 *    finds it — among the rings an earlier pull kept for the app first, then in the mailbox —
 *    by the deposit id the ring's seal named (`headlessRing.ts`). Then the rest of the start
 *    runs and the outbox (the account's word to its other devices, the receipts) is drained
 *    within the budget, and the stack is torn down. If the app asks for its own stack meanwhile,
 *    the run lets go at once: the ledger's entry stays, and the app declines it again (its seat
 *    marks the ring declined, its start replays the decline).
 *
 * Every way out is one named outcome, logged once as `call.decline_task`. An entry that is not
 * settled stays in the ledger, and the app declines it again at its next start or foreground
 * (`CallKeepService.replayHeldDeclines`).
 */

import { logger } from "@/infrastructure/logger";
import type { NotificationDeclineTaken } from "@/calling/native/CallKeepService.types";
import type { NotificationDeclineDelivery } from "@/calling/native/notificationDecline";
import {
  declinedRingOfEntry,
  pendingRingOf,
  type NotificationDecline,
} from "@/calling/native/callDeclineLedger";

/** Android's 30 s task budget, minus a stack's shutdown and JS start. */
export const HEADLESS_DECLINE_BUDGET_MS = 25_000;

export type HeadlessDeclineOutcome =
  | "already_running"
  /** The ledger holds no decline for the call: settled already, or expired. */
  | "settled_before"
  /** The payload names no ring this phone can read: nothing can ever be sent, the entry goes. */
  | "unreadable"
  /** App: the caller has the decline, or there is nothing more to send; the entry is settled. */
  | "declined_live"
  /** App: declined, and not delivered within the budget (held, or unsent); the entry stays. */
  | "kept_live"
  /** App: declined with its stack being built (or not live yet); the entry stays unless final. */
  | "app_running"
  /** App: declined with its stack another account's (the manager holds it); the entry stays. */
  | "live_not_serving"
  /** App: declined, and its stack could not prove its socket in the budget; the entry stays. */
  | "live_unreachable"
  | "no_stored_session"
  | "other_account"
  /**
   * No app, and the ring is not one this phone opened (a group ring, a ring posted before the
   * first unlock, or one the app presented): the entry stays, and the app declines it at its next
   * start or foreground (a group ring's, the server's MISSED once its ring window is over).
   */
  | "left_for_app"
  | "not_serving"
  | "session_unbound"
  | "yielded_to_app"
  | "no_mailbox"
  /**
   * No app: the judge found the declined ring's deposit and settled the decline — answered, or
   * one it may not or could not answer (said by name: `call.inbox.declined_ring`).
   */
  | "ring_settled"
  /** No app: the mailbox was read and the ring's deposit was not in it; the entry stays. */
  | "ring_not_found"
  | "pull_timeout"
  | "failed";

export interface HeadlessDeclineReport {
  outcome: HeadlessDeclineOutcome;
  detail: string | null;
}

/** The app's own stack, as a decline made beside it needs it. */
export interface HeadlessDeclineLiveStack {
  /** True once the connection answered or was replaced and connected, false at `maxWaitMs`. */
  proveConnected: (maxWaitMs: number) => Promise<boolean>;
}

/** The app in the process: its decline and the wait for it, whatever its stack's state. */
export interface HeadlessDeclineApp {
  /** The app's decline of the ring `payload` names (`CallKeepService.declineFromNotification`). */
  decline: (payload: string) => Promise<NotificationDeclineTaken | null>;
  /** Wait for it to reach the caller and settle the entry then (`settleWhenDelivered`). */
  settleWhenDelivered: (
    ledgerCallId: string,
    taken: NotificationDeclineTaken,
    budgetMs: number,
  ) => Promise<NotificationDeclineDelivery>;
}

/** A stack built for the run, as the no-app case needs it. */
export interface HeadlessDeclineInfra {
  standing: () => Promise<string>;
  whenSessionBound: (budgetMs: number) => Promise<"bound" | "app_wanted" | "deadline">;
  /** Settles when the app asks for its own stack. Stays pending until then. */
  appWanted: () => Promise<void>;
  /** The kept rings that were declined, answered (`HeadlessCallJudge.answerKeptDeclines`). */
  answerKeptDeclines: () => Promise<number>;
  /** The wake's own pull (`wakePull.ts`): `serve_first` when the serving run must go first. */
  wakePull: () => Promise<"pulled" | "serve_first">;
  whenMailboxServing: (budgetMs: number) => Promise<boolean>;
  pull: () => Promise<void>;
  /** The rest of the start (`endWakeProfile`). */
  endWakeProfile: () => Promise<void>;
  drainOutbox: (budgetMs: number) => Promise<void>;
}

export interface HeadlessDeclineDeps {
  /** The ledger's entry for `callId`, or null when it holds none. */
  entry: (callId: string) => Promise<NotificationDecline | null>;
  settle: (callId: string) => Promise<void>;
  appOwnsInfra: () => boolean;
  app: HeadlessDeclineApp;
  /** The app's stack for `account` (null: the ring names none), or why there is none. */
  liveStack: (account: string | null) => HeadlessDeclineLiveStack | { absent: string };
  restoreAccount: () => Promise<
    { kind: "account"; userId: string } | { kind: "none"; why: string }
  >;
  withInfra: <T>(
    userId: string,
    work: (infra: HeadlessDeclineInfra) => Promise<T>,
  ) => Promise<{ ran: true; value: T } | { ran: false; why: "app_running" }>;
  now: () => number;
  budgetMs: number;
}

const running = new Set<string>();

/** A decline task for `callId` runs in this process now (the app's replay leaves it to it). */
export function declineTaskRunning(callId: string): boolean {
  return running.has(callId);
}

export async function runHeadlessCallDecline(
  target: { callId: string },
  deps?: HeadlessDeclineDeps,
): Promise<HeadlessDeclineReport> {
  if (running.has(target.callId)) return report(target, done("already_running"));
  running.add(target.callId);
  try {
    const real = deps ?? (await import("./headlessCallDeclineDeps")).headlessCallDeclineDeps();
    return report(target, await run(target.callId, real));
  } catch (err) {
    return report(target, done("failed", err instanceof Error ? err.name : "unknown"));
  } finally {
    running.delete(target.callId);
  }
}

function report(target: { callId: string }, r: HeadlessDeclineReport): HeadlessDeclineReport {
  const fields = { outcome: r.outcome, detail: r.detail, callId: target.callId };
  if (r.outcome === "failed") logger.warn("call.decline_task", fields);
  else logger.info("call.decline_task", fields);
  return r;
}

const done = (outcome: HeadlessDeclineOutcome, detail: string | null = null) => ({
  outcome,
  detail,
});

/** `work`'s answer, or `timeout` at `budgetMs`; a late failure is said, never lost. */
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
        logger.warn("call.decline_task_late_failure", {
          error: err instanceof Error ? err.name : "unknown",
        }),
      );
    }
    return outcome;
  } finally {
    clearTimeout(timer);
  }
}

async function run(callId: string, deps: HeadlessDeclineDeps): Promise<HeadlessDeclineReport> {
  const startedAt = deps.now();
  const remaining = () => Math.max(0, deps.budgetMs - (deps.now() - startedAt));
  const entry = await deps.entry(callId);
  // MUTATION: run without the entry — a decline settled meanwhile (the app's own answer) is
  //   sent again, and a stack is built for nothing.
  if (!entry) return done("settled_before");
  const declined = declinedRingOfEntry(entry);
  if (!declined) {
    await deps.settle(callId);
    return done("unreadable");
  }

  if (deps.appOwnsInfra()) {
    const live = deps.liveStack(declined.account);
    // The proof first, so the decline's pull queues behind the reconnect it starts, and never
    // rides a socket that died behind.
    const proof: Promise<boolean | "absent"> =
      "absent" in live ? Promise.resolve("absent") : live.proveConnected(remaining());
    // MUTATION: declined only once the socket is proven (or only with a live stack) — a call
    //   seated and ringing here rings on, never marked declined, and nothing takes it later.
    const taken = await deps.app.decline(entry.payload);
    if (!taken) {
      await deps.settle(callId);
      return done("unreadable");
    }
    const proven = await proof;
    // MUTATION: not waited for — the task ends at once, Android stops the timers, and the
    //   reject waits for the ring to be opened some other time.
    const delivered = await deps.app.settleWhenDelivered(callId, taken, remaining());
    if (delivered === "settled") return done("declined_live", taken.outcome);
    if (proven === "absent" && "absent" in live) {
      return done(
        live.absent === "other-account" ? "live_not_serving" : "app_running",
        `${live.absent}:${taken.outcome}`,
      );
    }
    return done(proven ? "kept_live" : "live_unreachable", taken.outcome);
  }

  const ring = pendingRingOf(entry);
  // A group ring's decline needs the app's group calls; a ring this phone did not open names no
  // deposit. Both are left for the app's replay at its next start or foreground.
  if (!ring || ring.ring.kind !== "direct") return done("left_for_app");
  const account = await deps.restoreAccount();
  if (account.kind === "none") return done("no_stored_session", account.why);
  // MUTATION: any stored account — a decline made under one account is sent as another.
  if (ring.account !== null && account.userId !== ring.account) return done("other_account");

  const ran = await deps.withInfra(
    account.userId,
    async (infra): Promise<HeadlessDeclineReport> => {
      // The app asked for its stack: let go at once (the entry stays; the app declines it again).
      // MUTATION: not raced — the app's start waits behind this run for the network.
      const wanted = infra.appWanted().then(() => "app_wanted" as const);
      const step = <T>(work: () => Promise<T>) => {
        const attempt = within(work, remaining());
        // After a yield nobody awaits it: its failure is the torn-down stack's, not the run's.
        attempt.catch(() => undefined);
        return Promise.race([attempt, wanted]);
      };
      const standing = await step(() => infra.standing());
      if (standing === "app_wanted") return done("yielded_to_app");
      if (standing !== "member")
        return done("not_serving", standing === "timeout" ? null : standing);
      const bound = await infra.whenSessionBound(remaining());
      if (bound === "app_wanted") return done("yielded_to_app");
      if (bound === "deadline") return done("session_unbound");
      const answered = async () => (await deps.entry(callId)) === null;
      // A ring an earlier pull kept for the app is found first, before the mailbox is read.
      // MUTATION: the kept rings not read — a ring a deposit wake kept before the decline is never
      //   answered, and rings again when the app opens.
      const kept = await step(() => infra.answerKeptDeclines());
      if (kept === "app_wanted") return done("yielded_to_app");
      let found = await answered();
      let live: Promise<"live" | "failed"> | null = null;
      if (!found) {
        const route = await step(() => infra.wakePull());
        if (route === "app_wanted") return done("yielded_to_app");
        if (route === "timeout") return done("pull_timeout");
        if (route === "serve_first") {
          live = liveAfterWake(infra);
          const serving = await step(() => infra.whenMailboxServing(remaining()));
          if (serving === "app_wanted") return done("yielded_to_app");
          if (serving !== true) return done("no_mailbox");
          const pulled = await step(() => infra.pull());
          if (pulled === "app_wanted") return done("yielded_to_app");
          if (pulled === "timeout") return done("pull_timeout");
        }
        found = await answered();
      }
      // The rest of the start, then the outbox drained (the account's word to its other devices,
      // the receipts the pull queued) before the stack goes.
      // MUTATION: never drained — the siblings keep a missed call for a ring declined here.
      const liveStart = live ?? liveAfterWake(infra);
      const started = await step(() => liveStart);
      if (started === "app_wanted") return done("yielded_to_app");
      if (started === "live") await within(() => infra.drainOutbox(remaining()), remaining());
      return done(
        found ? "ring_settled" : "ring_not_found",
        started === "live"
          ? null
          : started === "timeout"
            ? "live_start_unsettled"
            : "live_start_failed",
      );
    },
  );
  return ran.ran ? ran.value : done("app_running");
}

/** The wake profile ended and the start settled; a failure is said by name, never thrown. */
function liveAfterWake(infra: HeadlessDeclineInfra): Promise<"live" | "failed"> {
  return infra.endWakeProfile().then(
    () => "live" as const,
    err => {
      logger.warn("call.decline_task_live_start_failed", {
        error: err instanceof Error ? err.name : "unknown",
      });
      return "failed" as const;
    },
  );
}
