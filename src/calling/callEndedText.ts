import { CallEndReason } from "./types/CallTypes";

/**
 * What the toast says when a call is over. A Space is left, not ended. A call
 * this account ended by blocking the other person says so; one the
 * other person ended by blocking this account says only that it ended — the
 * app does not tell a person who blocked them (the chat simply disappears).
 * Blocking only a person's calls says so in the blocker's words —
 * what was blocked is a fact the toast should not blur into the whole person —
 * and the person blocked reads the plain text, as the app never tells them.
 */
export function callEndedText(isGroupCall: boolean, reason: CallEndReason): string {
  if (isGroupCall) return "Left Space";
  if (reason === CallEndReason.BLOCKED_BY_YOU) return "Call ended: you blocked this person";
  if (reason === CallEndReason.CALLS_BLOCKED_BY_YOU)
    return "Call ended: you blocked calls from this person";
  // Their device left their account during the call: the call with it is over.
  if (reason === CallEndReason.PEER_DEVICE_REMOVED)
    return "Call ended: their device was removed from their account";
  // The group call's host removed this phone.
  if (reason === CallEndReason.REMOVED_FROM_CALL) return "You were removed from the call";
  return "Call Ended";
}
