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

import { callKind, type Call } from "@/calling/types/CallTypes";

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
