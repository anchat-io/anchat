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
import {
  formatUserError,
  PIP_OFF_FOR_SCREENSHOT_BLOCK,
  screenshotBlockFailedError,
} from "@/shared/errorMessages";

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
  /** The block is held now (the call needs it and its surface covers the app). */
  active: boolean;
  /** The call needs the block, wherever its surface is: what picture-in-picture follows. */
  needed: boolean;
  /**
   * The rows of everyone in the call were read. Before that `needed` is the fail-closed
   * guess (unknown reads as on): PiP stays off, but nothing is said of it yet.
   */
  read: boolean;
}

let decision: CallScreenshotDecision | null = null;
const decisionListeners = new Set<() => void>();

/** Said by the guard after it acquired (or released) the block for `callId`. */
export function publishCallScreenshotDecision(next: CallScreenshotDecision | null): void {
  if (
    next?.callId === decision?.callId &&
    next?.active === decision?.active &&
    next?.needed === decision?.needed &&
    next?.read === decision?.read
  ) {
    return;
  }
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

/** The longest the block may hold Android's in-app ring off the screen. */
export const RING_BLOCK_WAIT_MS = 300;

/**
 * Whether Android's in-app ring (a Modal: its own window, which copies the Activity's
 * FLAG_SECURE only when it is created) may open now for `callId`: once the guard decided for
 * this call, and — when the call needs the block — once the block's `prevent` is no longer on
 * its way. Opened before that, the ring's window missed the flag for as long as it was up.
 * A `prevent` that failed opens it all the same: a ring nobody can see is a missed call.
 * While the phone is locked, or the app is not in front (`noActivity`: no Activity the block
 * could land on, and the request may never settle), the ring waits for nothing: it opens at
 * once, and the block is asserted again when the app comes to the front.
 * Whatever the block does, the ring waits at most `RING_BLOCK_WAIT_MS` (`waitedMs`, since the
 * ring was first drawn here): a `prevent` that never settles, or a guard that never decided
 * (it failed to load), does not hide a ring. The block lands a moment later.
 * Other platforms draw no in-app ring window.
 * MUTATION: opened at once — a screenshot of the ring of a protected call.
 */
export function ringModalMayShow(input: {
  os: string;
  callId: string;
  decision: CallScreenshotDecision | null;
  capture: ScreenCaptureState;
  noActivity: boolean;
  waitedMs: number;
}): boolean {
  if (input.os !== "android") return true;
  // MUTATION: gated while locked — a block request that never settles hides the ring for good.
  if (input.noActivity) return true;
  // MUTATION: no bound — a block that never settles is a ring nobody sees.
  if (input.waitedMs >= RING_BLOCK_WAIT_MS) return true;
  if (input.decision?.callId !== input.callId) return false;
  if (!input.decision.active) return true;
  return input.capture.applied || !input.capture.pending;
}

/**
 * Whether picture-in-picture may run for `callId`: not while the call needs Screenshot Block —
 * the PiP window is drawn by the system, outside the protected window — and not before the
 * guard decided for the call (an undecided call is protected).
 * MUTATION: PiP left on — a protected call's picture can be captured from its PiP window.
 */
export function pipAllowed(callId: string, d: CallScreenshotDecision | null): boolean {
  return d?.callId === callId && !d.needed;
}

/** iPhone: the line saying why there is no PiP, while the block protects the call; else null. */
export function pipOffNotice(
  os: string,
  callId: string,
  d: CallScreenshotDecision | null,
): string | null {
  // MUTATION: said before the rows were read — a call that needs no block flashes the notice.
  return os === "ios" && d?.callId === callId && d.needed && d.read
    ? PIP_OFF_FOR_SCREENSHOT_BLOCK
    : null;
}

/**
 * The call needs the block and the platform refused it: the notice, with its code, on the call
 * screen and on Android's ring (which opens all the same). Null otherwise.
 * MUTATION: nothing said — a call the user believes protected can be captured.
 */
export function blockFailedNotice(
  callId: string,
  d: CallScreenshotDecision | null,
  capture: ScreenCaptureState,
): string | null {
  return d?.callId === callId && d.active && capture.failed
    ? formatUserError(screenshotBlockFailedError())
    : null;
}

/**
 * Whether the PiP notice is open: only after its "!" was tapped in this call (`openFor` names
 * the call it was opened in), closed again in the next call.
 * MUTATION: open without a tap — the notice back over the call's picture.
 */
export function pipNoticeOpen(
  notice: string | null,
  callId: string | null,
  openFor: string | null,
): boolean {
  return notice !== null && callId !== null && openFor === callId;
}
