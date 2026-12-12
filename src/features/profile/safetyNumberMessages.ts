/**
 * Turning a refresh verdict into something a person can act on.
 *
 * Separated from the screen so the wording of a security warning is not buried
 * in JSX, and so the mapping is exhaustive over the union — a new verdict added
 * to `refreshPeerTrust` fails the type check here instead of silently rendering
 * nothing.
 *
 * SILENCE IS RESERVED FOR THE ORDINARY OUTCOMES. `unchanged` and `accepted`
 * produce no message; everything else does, including the states that stored
 * nothing. A refresh that quietly declined to accept a roster and said so to
 * no one would leave the user trusting a device set that this device has just
 * refused.
 */

import type { RefreshPeerTrustResult } from "@/core/use-cases/peerTrust/refreshPeerTrust";
import type { LinkRefusal } from "@/data/crypto/v2/rosterChain";
import type { PeerTrustStatus, ScannedCodeOutcome } from "@/data/crypto/v2/peerTrust";

interface SafetyNumberWarning {
  title: string;
  body: string;
}

/**
 * This account's keys are not served to ours: the two share no conversation. Not "offline", not "no devices" — said as what it is.
 */
export const NOT_SHARED_WARNING: SafetyNumberWarning = {
  title: "Not available yet",
  body:
    "You can compare safety numbers with someone once you share a conversation — after a " +
    "message request is accepted, or in a group you are both in.",
};

export function describeRefreshOutcome(result: RefreshPeerTrustResult): SafetyNumberWarning | null {
  if (result.anchor === "purged") {
    return {
      title: "This account no longer exists",
      body:
        "It was deleted by its owner. Your device will not accept any identity for it, so " +
        "nothing you send can reach whoever answers in its place.",
    };
  }
  if (result.anchor === "substituted") {
    return {
      title: "This contact's identity was replaced",
      body:
        "The server is presenting a different identity key for this contact, without the change " +
        "having been announced. Your device refused it and kept the one you already had. Do not " +
        "send anything sensitive until you have reached this contact another way.",
    };
  }

  switch (result.roster) {
    case "equivocation":
      return {
        title: "Conflicting device lists",
        body:
          "The server presented a different set of devices under a list number your device has " +
          "already seen. Two different lists cannot both be that number. Your device kept the " +
          "one it had.",
      };
    case "rolled-back":
      return {
        title: "The server sent an older device list",
        body:
          "This is what hiding a removed device looks like. Your device kept the newer list it " +
          "already had.",
      };
    case "refused":
      return refusalMessage(result.refusal);
    case "unchanged":
    case "accepted":
      // The ordinary outcomes — unless the list they left us holding has
      // expired. The contact's devices refresh it well before that, so an
      // expired one means newer lists are not reaching this device.
      return result.stalled
        ? {
            title: "This contact's device list is out of date",
            body:
              "Their devices should have renewed it, and the AnChat nodes have not delivered a newer " +
              "one. That is what hiding a removed device looks like. Be careful with anything " +
              "sensitive until it updates.",
          }
        : null;
    default:
      return null;
  }
}

/**
 * A link the chain rule refused. Grouped by what it means to the
 * person reading it, not by the check that caught it: every one of them is
 * "your device kept the list it had", and the difference that matters is
 * whether the account itself, or only a device on it, is in question.
 */
function refusalMessage(reason: LinkRefusal | undefined): SafetyNumberWarning {
  switch (reason) {
    case "root-substituted":
      return {
        title: "This contact's identity was replaced",
        body:
          "The server is presenting a different history for this contact's account than the one " +
          "your device already knows. Your device refused it. Do not send anything sensitive " +
          "until you have reached this contact another way.",
      };
    case "bad-cosignature":
    case "cosigner-not-active":
    case "cosigner-credential-mismatch":
      return {
        title: "A device was added without approval",
        body:
          "The new device list was not approved by any of this contact's devices — only by " +
          "their recovery phrase, which is what a stolen phrase looks like. Your device refused " +
          "it and kept the devices it already trusted.",
      };
    case "revoked-device-returned":
      return {
        title: "A removed device came back",
        body:
          "The device list puts back a device this contact removed. A removed device can never " +
          "return, so your device refused it.",
      };
    default:
      return {
        title: "Device list could not be verified",
        body:
          "It does not follow from the list your device already has. Your device refused it " +
          "and kept the one it had.",
      };
  }
}

/**
 * The profile row's label.
 *
 * Each state gets its own words. "Verify contact" and "Safety number changed"
 * are not the same request, and a single label that covers both would make the
 * row useless as a signal — the whole point is that a glance at the profile
 * tells you whether anything moved.
 */
export function verificationRowLabel(status: PeerTrustStatus): string {
  switch (status.kind) {
    case "verified":
      return "Verified";
    case "account-key-changed":
      return "Safety number changed";
    case "roster-changed":
      return "New device — confirm";
    case "unknown":
      return "Verify contact";
    default:
      return "Verify contact";
  }
}

/**
 * The row's icon tint.
 *
 * These are the literals the neighbouring rows in the profile use, not theme
 * tokens. `theme.colors.textSecondary` is a lighter grey than the mute, block
 * and background rows sitting directly above and below, so a themed tint made
 * this one row look faded and out of place. Matching siblings beats matching
 * the palette when the whole group is read as one list.
 */
export function verificationRowTint(status: PeerTrustStatus): string {
  switch (status.kind) {
    case "verified":
      return "#10B981";
    case "account-key-changed":
      return "#FF3B30";
    case "roster-changed":
      return "#FF9F0A";
    default:
      return "#9CA3AF";
  }
}

/**
 * What to tell the user after a scan.
 *
 * The three outcomes that are NOT a match are deliberately three different
 * messages. "You scanned someone else's code" and "the numbers disagree" look
 * identical to the code — both are a value that is not the expected one — and
 * are completely different to the person holding the phone. Only the second is
 * a security event, and saying so about the first is how people learn to
 * dismiss the warning.
 */
export function describeScanOutcome(outcome: ScannedCodeOutcome): SafetyNumberWarning {
  switch (outcome.kind) {
    case "match":
      return {
        title: "Verified",
        body:
          "The codes match, so nobody is between you and this contact.\n\n" +
          "Ask them to scan yours as well. A match proves both sides hold the right keys right " +
          "now, but only the phone that scanned keeps a record — so only that phone will warn " +
          "you if the other one's identity ever changes.",
      };
    case "mismatch":
      return {
        title: "The codes do not match",
        body:
          "This is your contact's code, but it carries a different number than your phone " +
          "computed. Either one of you is looking at a stale screen, or someone is intercepting " +
          "this conversation. Do not send anything sensitive until you have checked another way.",
      };
    case "wrong-person":
      return {
        title: "That is a different contact's code",
        body: "It is a valid AnChat code, just not this contact's. Check whose phone you scanned.",
      };
    case "not-an-anchat-code":
      return {
        title: "Not an AnChat code",
        body: "Ask your contact to open this same screen so their code is on the display.",
      };
    case "unsupported-version":
      return {
        title: "Code from a different app version",
        body: `Your contact's app produces a code this version cannot read (format ${outcome.version}). One of you needs to update.`,
      };
    case "malformed":
      return {
        title: "The code could not be read",
        body: "Try again, and make sure the whole code is inside the frame.",
      };
    case "not-ready":
      return {
        title: "Not ready yet",
        body: "This contact's keys have not been fetched yet. Close this and open it again.",
      };
  }
}

/**
 * A friend this device holds no open door of: their keys cannot be read now, so the numbers stay
 * hidden (a comparison against stored ones would verify nothing current) and the screen asks for
 * a reconnect (`relations.reconnect`).
 */
export const RECONNECTING_WARNING: SafetyNumberWarning = {
  title: "Reconnecting",
  body:
    "AnChat is reconnecting with this contact. The numbers will be shown again once you're " +
    "connected.",
};
