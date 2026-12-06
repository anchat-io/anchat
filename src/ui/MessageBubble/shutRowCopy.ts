/**
 * The sentence a shut message row says, one per fact.
 *
 * Pure and apart from the bubble so a test can hold the copy: the failure it
 * guards against is two different facts drawn as one line, and "🔒 Unable to
 * decrypt" for a message that is genuine and was sent from a device since
 * removed sends the user looking for a key that is not at fault.
 */

import { messageUpdateRequired } from "@/shared/errorMessages";

interface ShutRowKinds {
  unsupportedSuite?: boolean;
  unopenableHere?: boolean;
  notAddressedHere?: boolean;
  expiredHere?: boolean;
  ownNotKept?: boolean;
  senderRevoked?: boolean;
  /** No session with the sender's device is held here. */
  awaitingSession?: boolean;
}

export function shutRowText(kinds: ShutRowKinds): string {
  // A body this build cannot read (open state `update-required`): its own
  // words, MSG-024, never "Unable to decrypt".
  if (kinds.unsupportedSuite) return `⬆️ ${messageUpdateRequired.message}`;
  if (kinds.unopenableHere) return "🕓 Sent before this device could read it";
  if (kinds.notAddressedHere) return "📨 Sent before the sender's app knew this device";
  if (kinds.expiredHere) return "⌛ Expired before it reached this device";
  if (kinds.ownNotKept) return "📤 Sent from this device — its text was not kept here";
  if (kinds.senderRevoked) return "🚫 Sent from a device that was removed";
  // Waiting on the sender, not on a key and not a fault: no word of decrypting,
  // so the user is not sent looking for one.
  if (kinds.awaitingSession) return "⏳ Waiting for the sender's device";
  return "🔒 Unable to decrypt";
}
