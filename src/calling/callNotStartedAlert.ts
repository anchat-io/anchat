/**
 * What the user is told when a 1:1 call they asked for never started — one
 * place for every screen that starts a call (profile, friends, call history).
 *
 * A call refused before it exists (P2PCallHandler.initiateCall) names its own
 * reason: this account blocks the callee, blocks only the callee's calls, or its unblock of them has not landed yet — sending, or
 * parked until the next boot. A start asked while another is
 * being placed or is live names that (CallManager's single flight), a call back with no conversation to call in says so, and another call (a phone call) that could not be put on hold says to end it. Read by
 * `code`, not by class, so a screen can say it without loading the calling
 * stack's native modules. Anything else is the generic "couldn't connect".
 *
 * Every alert says that it was raised AND, when its button is pressed, that it
 * was seen (`call.not_started_alert_seen`): a refusal logged with no "seen" after
 * it is an alert the phone never showed (the XR: the refusal
 * was logged and nothing appeared) — a fact a later round can read, not a guess.
 */
import { showAlert } from "@/shared/alert";
import { logger } from "@/infrastructure/logger";
import { formatUserError, ringLimitError } from "@/shared/errorMessages";

/** The refusals a screen's call start can meet before anything exists, by code. */
const NAMED: Record<string, (e: { unblock?: unknown }) => { title: string; body: string }> = {
  CALLS_BLOCKED_BY_CALLER: () => ({
    title: "Can't call",
    body: "You have blocked calls from this person. Unblock their calls to call them.",
  }),
  CALL_BLOCKED_BY_CALLER: () => ({
    title: "Can't call",
    body: "You blocked this user. Unblock them to call.",
  }),
  CALL_UNBLOCK_PENDING: e => ({
    title: "Can't call yet",
    body:
      e.unblock === "parked"
        ? "Your unblock hasn't gone through yet. Close AnChat completely and open it again to resend it."
        : "Your unblock is still on its way. Try again in a moment.",
  }),
  CALL_ALREADY_ACTIVE: () => ({
    title: "Can't call",
    body: "You're already in a call. End it to start another.",
  }),
  CALL_START_IN_PROGRESS: () => ({
    title: "Can't call yet",
    body: "Another call is being placed. Try again once it has started or ended.",
  }),
  NO_DIRECT_CONVERSATION: () => ({
    title: "Can't call",
    body: "You can call only people you have a chat with.",
  }),
  // Another call holds the microphone and could not be put on hold (Android).
  OTHER_CALL_IN_THE_WAY: () => ({
    title: "Can't call",
    body: "End your other call to call.",
  }),
};

/**
 * Refusals the screen says nothing about: what replaced the start is on screen already (a ring
 * that arrived while the call was being placed).
 */
const UNSAID: ReadonlySet<string> = new Set(["CALL_START_OVERTAKEN"]);

function show(code: string, title: string, body: string): void {
  logger.info("call.not_started_alert", { code });
  showAlert(title, body, [
    { text: "OK", onPress: () => logger.info("call.not_started_alert_seen", { code }) },
  ]);
}

export function alertCallNotStarted(error: unknown): void {
  const e = (error ?? {}) as { code?: unknown; unblock?: unknown };
  const code = typeof e.code === "string" ? e.code : null;
  if (code && UNSAID.has(code)) {
    logger.info("call.not_started", { code });
    return;
  }
  const named = code ? NAMED[code] : undefined;
  if (code && named) {
    logger.info("call.not_started", { code, unblock: e.unblock });
    const { title, body } = named(e);
    show(code, title, body);
    return;
  }
  // The screens alert and nothing else: the cause is said here, once.
  logger.warn("call.not_started", {
    error: error instanceof Error ? error.message : String(error),
  });
  show("UNNAMED", "Couldn't connect", "We couldn't start your call. Please try again in a moment.");
}

/**
 * A call that was placed and rang nobody: every device of the person refused
 * the ring over its hour's budget (`RING_BUDGET_SPENT`, CallSignaling.ring).
 * Said by the overlay's `call:error`, the one place a setup failure is told.
 * Returns whether the error was that refusal.
 */
export function alertRingLimited(error: unknown): boolean {
  const e = (error ?? {}) as { code?: unknown; retryAfterSeconds?: unknown };
  if (e.code !== "RING_BUDGET_SPENT") return false;
  const after = typeof e.retryAfterSeconds === "number" ? e.retryAfterSeconds : null;
  logger.info("call.ring_limited", { retryAfter: after });
  show("RING_BUDGET_SPENT", "Can't call right now", formatUserError(ringLimitError(after)));
  return true;
}
