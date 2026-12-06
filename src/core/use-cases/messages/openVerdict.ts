/**
 * What an open refusal MEANS for the row that stays unopened.
 *
 * Every reader names its refusals in its own words — the pairwise ratchet, the
 * sender chain, the archive — and the screen needs one of these answers:
 * waiting for a key, waiting for the sender to be judged, waiting for the
 * session a sender's handshake creates, never here, or refused. Mapped in one
 * place, so two readers of one refusal cannot tell the user two different
 * things about it.
 */

import type { DecryptDirectFailure } from "./decryptDirectMessage";
import type { MessageOpenState } from "@/data/repositories/MessageOpenStateRepository";

/** A direct message's refusal. */
export function directOpenState(reason: DecryptDirectFailure): MessageOpenState {
  switch (reason) {
    case "initiator-unverified":
    case "initiator-unlisted":
      // Both are a device this one has not seen on its account's roster — yet.
      // A roster change reopens them; nothing else will.
      return "awaiting-sender";
    case "no-session":
      // No session recognised it: most often written after a handshake this
      // device has not taken in yet. The session landing reopens it.
      return "awaiting-session";
    case "sender-device-revoked":
      // A genuine message from a device its account has since removed.
      // Judged by the sender device's standing when it is opened, so no refresh
      // or key changes it; its own fact, not a failed check on the bytes.
      return "sender-device-revoked";
    case "not-addressed-to-this-device":
      // The sender's roster predated this device: never openable as it is, and
      // its own fact — a placeholder its sender can be asked to fill.
      return "not-addressed";
    default:
      // Every other direct refusal is a failed check on bytes that will not
      // change: a forged or altered envelope, a spent prekey, a dead session.
      return "refused";
  }
}

/**
 * The reasons that are THIS DEVICE's fault, never the sender's: an open or a seal that threw here (`reopen-failed`: a lane
 * stall, a seal that failed), a write of the opened row that threw
 * (`reopen-write-failed`). Nothing about the message is known from them.
 */
export const LOCAL_OPEN_FAULTS: ReadonlySet<string> = new Set([
  "reopen-failed",
  "reopen-write-failed",
]);

/**
 * A group or archive message's refusal, or null for a fault of this device.
 *
 * `replayed` from the sender chain, for a row this device never opened, means
 * the chain it holds starts AFTER that message — it was handed the key at a
 * later position, so the message was sealed before it could read it. That is
 * the "before this key" case, and it is permanent: waiting changes nothing.
 *
 * NULL: a local fault (`LOCAL_OPEN_FAULTS`). It is not the peer's refusal and
 * is never recorded as one: it used to be stored `refused`, drawn
 * "Unable to decrypt", and dropped from the conversations awaiting a key — a
 * lane stall made a readable message unreadable for good. Nothing is recorded;
 * the caller logs it as this device's error and the row is tried again at the
 * next pass.
 *
 * A body this build cannot read is `update-required`, its own state.
 */
export function groupOpenState(reason: string, detail?: string): MessageOpenState | null {
  if (LOCAL_OPEN_FAULTS.has(reason)) return null;
  if (reason === "unsupported-suite" || reason === "unsupported-extension") {
    return "update-required";
  }
  if (reason === "awaiting-key") return "awaiting-key";
  if (reason === "sent-by-this-device") return "sent-here-not-kept";
  // An archive row signed by an account this device has not pinned: the key
  // is here, the signer's roster is not. A refresh of theirs reopens it.
  if (reason === "unknown-signer") return "awaiting-sender";
  if (reason === "retired-epoch") return "unopenable";
  // Stored before versions were named: never openable, not tamper.
  if (reason === "unversioned") return "unopenable";
  if (reason === "refused" && (detail === "replayed" || detail === "stale-epoch")) {
    return "unopenable";
  }
  return "refused";
}
