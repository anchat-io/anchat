/**
 * Screenshot Block during a call, 1:1 and group calls of up to 4 alike: the call is
 * protected by the rule a 1-on-1 chat follows (`personGuard`), read over the people in
 * the call — this account and everyone else in it. On when any of them has Screenshot
 * Block on, or when this device does not hold someone's full profile (their flag is then
 * unknown, and an unknown flag is not "off"). A Space is not a call of people this rule
 * reads: it is outside this.
 *
 * Held only while the call's own surface covers the app (`selectCallSurfaceCoversApp`):
 * the call screen, Android's in-app ring and picture-in-picture. Not the mini player,
 * which shows no name and no picture, and leaves the app in view behind it.
 *
 * Pure: the component (`CallScreenshotGuard`) reads the store and the rows.
 */

import type { User } from "@/db/types";
import { callKind, type Call } from "@/calling/types/CallTypes";
import { personGuard } from "./hooks/useChatScreenshotGuard";
import type { ScreenCaptureState } from "./ScreenCaptureBridge";

/**
 * Everyone in `call` but this account, whose flags the rule reads: the two of a 1:1
 * call, and every tile of a group call (a tile this phone shows nobody on included —
 * nobody's row answers for it, so it reads as unknown). Null when no call or a Space.
 */
export function callScreenshotPeople(
  call: Pick<Call, "callerId" | "calleeId" | "mesh" | "isGroupCall"> | null,
  selfUserId: string,
  tileUserIds: readonly string[],
): string[] | null {
  if (!call || callKind(call) === "space") return null;
  const people = new Set<string>([call.callerId, call.calleeId ?? "", ...tileUserIds]);
  people.delete(selfUserId);
  people.delete("");
  return [...people].sort();
}

/** The owner a call holds the native block under. */
export function callScreenshotOwner(callId: string): string {
  return `call:${callId}`;
}

/**
 * Whether a call needs the block, from this account's row and everyone else's (null: not
 * read, or none). A live call with nobody else named in it reads as unknown: on.
 * MUTATION: an empty list read as nobody with the flag — a call whose people are not known
 * yet can be captured.
 */
export function callGuardActive(self: User | null, others: ReadonlyArray<User | null>): boolean {
  return others.length === 0 ? true : personGuard(self, others).active;
}

/** The guard's decision for one call, as the in-app ring reads it before it opens. */
export interface CallScreenshotDecision {
  callId: string;
  active: boolean;
}

let decision: CallScreenshotDecision | null = null;
const decisionListeners = new Set<() => void>();

/** Said by the guard after it acquired (or released) the block for `callId`. */
export function publishCallScreenshotDecision(next: CallScreenshotDecision | null): void {
  if (next?.callId === decision?.callId && next?.active === decision?.active) return;
  decision = next;
  for (const l of decisionListeners) l();
}

export function callScreenshotDecision(): CallScreenshotDecision | null {
  return decision;
}

export function subscribeCallScreenshotDecision(listener: () => void): () => void {
  decisionListeners.add(listener);
  return () => decisionListeners.delete(listener);
}

/**
 * Whether Android's in-app ring (a Modal: its own window, which copies the Activity's
 * FLAG_SECURE only when it is created) may open now for `callId`: once the guard decided for
 * this call, and — when the call needs the block — once the block's `prevent` is no longer on
 * its way. Opened before that, the ring's window missed the flag for as long as it was up.
 * A `prevent` that failed opens it all the same: a ring nobody can see is a missed call.
 * Other platforms draw no in-app ring window.
 * MUTATION: opened at once — a screenshot of the ring of a protected call.
 */
export function ringModalMayShow(input: {
  os: string;
  callId: string;
  decision: CallScreenshotDecision | null;
  capture: ScreenCaptureState;
}): boolean {
  if (input.os !== "android") return true;
  if (input.decision?.callId !== input.callId) return false;
  if (!input.decision.active) return true;
  return input.capture.applied || !input.capture.pending;
}
