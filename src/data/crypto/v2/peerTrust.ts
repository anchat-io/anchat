/**
 * What a peer's roster means for the user, and the names for what a
 * roster refresh came to.
 *
 * Pure. Whether a served roster EXTENDS the chain this device holds — the
 * rollback, equivocation and authorization checks — is `rosterChain.ts`, the
 * one rule every verifier applies. This module takes the chain's
 * result and what the user once confirmed, and says what the screen owes them.
 */

import { constantTimeEqual, toBase64 } from "@/data/crypto/utils/encoding";
import type { SignedRoster } from "./roster";
import type { LinkRefusal } from "./rosterChain";
import { decodeVerificationCode } from "./verificationCode";
import { rosterCommitment } from "./safetyNumber";

/**
 * The change topic for one peer's trust state.
 *
 * A helper rather than a string literal at each call site: the emitter's
 * topics are plain strings, so a typo in one place silently stops a screen
 * from updating and nothing fails.
 */
export function peerTrustTopic(peerUserId: string): string {
  return `peer_trust_changed:${peerUserId}`;
}

/**
 * A peer's roster MOVED on this device (a link was stored): a device may have joined or left
 * an account this one holds a relation with. The profile distribution looks again at who is
 * owed a grant — a new device of a holder is handed the key at once,
 * not at the next message. Payload `{ userId, recoveryLink? }`: `recoveryLink` (hex of the link's
 * `rosterLinkHash`) when the links accepted include one authorized by the account's RECOVERY key
 * — a full recovery, judged under the pinned key — the newest such (a co-member
 * re-announces the groups its account shares with it, `GroupLogRuntime.announceToRecovered`).
 */
export const PEER_ROSTER_ADVANCED = "peer_roster_advanced";

/** The payload of `PEER_ROSTER_ADVANCED`. */
export interface PeerRosterAdvanced {
  userId: string;
  recoveryLink?: string;
}

/**
 * A peer announced a roster change (`roster.changed`) that this device has not
 * fetched yet.
 *
 * Distinct from `peerTrustTopic`, which announces that STORED trust state
 * changed. This one says the stored state is now known to be BEHIND, so a
 * screen showing it can refresh rather than keep presenting a device set the
 * peer has already moved on from (`peerTrustRefreshGate`).
 */
export function peerTrustStaleTopic(peerUserId: string): string {
  return `peer_trust_stale:${peerUserId}`;
}

/**
 * What fetching a peer's roster chain came to. The chain rule itself
 * is `rosterChain.ts`; this names its outcome for the caller and the screen.
 *
 *   accepted      newer links, each extending the last — stored
 *   unchanged     nothing newer than what we hold
 *   rolled-back   older than what we hold: suppression or replay
 *   equivocation  a DIFFERENT link at a version we hold: two histories
 *   refused       a link the rule does not accept — `reason` says which part
 */
export type PeerRosterOutcome =
  | { kind: "accepted" }
  | { kind: "unchanged" }
  | { kind: "rolled-back"; heldVersion: number; servedVersion: number }
  | { kind: "equivocation"; version: number }
  | { kind: "refused"; reason: LinkRefusal; version: number }
  /** A link dated past this device's server time: judged again later. */
  | { kind: "not-yet"; version: number; issuedAt: string };

export type PeerTrustStatus =
  /** No anchor pinned yet — nothing has been fetched for this peer. */
  | { kind: "unknown" }
  /** Known, never verified out of band. */
  | { kind: "unverified" }
  /** Verified, and nothing has changed since. Carries WHEN, because a date is
   *  what makes "verified" a fact the user can place rather than a label. */
  | { kind: "verified"; verifiedAt: string }
  /**
   * The account key is not the one the user verified. The loud case:
   * "Safety number with X changed — verify before sending."
   */
  | { kind: "account-key-changed" }
  /**
   * The account key still matches; the device set does not. The cheap,
   * specific case: "X added or removed a device — confirm."
   */
  | {
      kind: "roster-changed";
      verifiedAtVersion: number;
      currentVersion: number;
      /**
       * The current device list is the one last seen on the safety page: the chat's notice has
       * nothing more to say. Still not confirmed: the kind stays `roster-changed`.
       */
      seen: boolean;
    };

interface PeerTrustInputs {
  /** Null until this device has fetched the peer's anchor and roster. */
  current: {
    /** The peer's account key as currently pinned, base64. */
    peerAccountPublicKey: string;
    roster: SignedRoster;
  } | null;
  /** Null until the user has verified this peer. */
  verified: {
    /** The peer's account key at the moment the user confirmed it, base64. */
    peerAccountPublicKey: string;
    rcValue: string;
    rcRosterVersion: number;
    verifiedAt: string;
    /** The commitment of the device list last seen on the safety page; null when none. */
    seenRcValue: string | null;
  } | null;
}

export interface PeerTrust {
  status: PeerTrustStatus;
  /**
   * The peer's device set described in words, NOT as a comparable number.
   *
   * `RC` commits to the roster of ONE account. This screen would show
   * `RC(them)` while their screen shows `RC(you)` — two different values that
   * can never match, presented as if they should.
   *
   * It is also unnecessary. Once the safety number is verified the peer's
   * account key is known, and any roster that verifies under it is
   * authentically theirs. What remains is whether the peer INTENDED that
   * device set, which is a question for them, not a hash to read aloud. So
   * `RC` stays the change detector behind the key-change prompt, and the UI says
   * "1 device".
   */
  devices: { count: number; rosterVersion: number } | null;
}

/**
 * Derive the verification state. Never stored — always computed.
 *
 * CHEAP ON PURPOSE. This runs per contact in a list and on every conversation
 * open, so it must not touch the safety number: `accountFingerprint` is 5200
 * rounds of SHA-512, deliberately, and running it per row would stall the
 * screen. It does not need to. `SN_acct` is a deterministic function of the
 * two account keys and the two account ids; this device's own key is fixed for
 * the account and the ids never move, so the number changes IF AND ONLY IF the
 * peer's key changes. Comparing the key is the same question at the cost of a
 * string comparison, and `RC` is a single SHA-256.
 *
 * The number itself is computed only where it is shown.
 *
 * The order of the two change checks is not arbitrary. A substituted account
 * key also produces a different roster commitment, so a roster-first check
 * would report the weaker, cheaper prompt for the strongest possible signal —
 * telling a user "confirm this device" when what actually happened is that
 * someone replaced their contact's identity.
 */
export function derivePeerTrustStatus(inputs: PeerTrustInputs): PeerTrust {
  if (!inputs.current) return { status: { kind: "unknown" }, devices: null };

  const devices = {
    count: inputs.current.roster.devices.length,
    rosterVersion: inputs.current.roster.rosterVersion,
  };

  if (!inputs.verified) return { status: { kind: "unverified" }, devices };

  if (inputs.verified.peerAccountPublicKey !== inputs.current.peerAccountPublicKey) {
    return { status: { kind: "account-key-changed" }, devices };
  }
  const currentRc = toBase64(rosterCommitment(inputs.current.roster).value);
  if (currentRc !== inputs.verified.rcValue) {
    return {
      status: {
        kind: "roster-changed",
        verifiedAtVersion: inputs.verified.rcRosterVersion,
        currentVersion: inputs.current.roster.rosterVersion,
        // By the commitment, never a flag or a version: the next change of the device list
        // no longer matches and the notice comes back by itself.
        // MUTATION: a stored "dismissed" flag — the next new device shows no notice.
        seen: inputs.verified.seenRcValue === currentRc,
      },
      devices,
    };
  }
  return { status: { kind: "verified", verifiedAt: inputs.verified.verifiedAt }, devices };
}

export type ScannedCodeOutcome =
  /** The scanned value is the one this device computed. Verification stands. */
  | { kind: "match" }
  /**
   * A valid AnChat code from a DIFFERENT account. Named separately because it
   * is a wrong camera aim, not an attack, and telling someone they may be
   * under surveillance for pointing at the wrong phone destroys the warning's
   * credibility.
   */
  | { kind: "wrong-person"; scannedUserId: string }
  /** The right person's code, a different number. THIS is the attack signal. */
  | { kind: "mismatch" }
  | { kind: "not-an-anchat-code" }
  | { kind: "unsupported-version"; version: string }
  | { kind: "malformed" }
  /** Nothing fetched for this peer yet, so there is nothing to compare to. */
  | { kind: "not-ready" };

/**
 * Judge a scanned QR against what this device holds.
 *
 * Pure. The order matters: the identity in the scanned code is checked BEFORE
 * its value, so a mismatch is only ever reported when the two codes genuinely
 * describe the same pair and disagree.
 */
export function evaluateScannedCode(
  text: string,
  expectedPeerUserId: string,
  expectedSafetyNumber: Uint8Array | null,
): ScannedCodeOutcome {
  const decoded = decodeVerificationCode(text);
  if (!decoded.ok) {
    return decoded.reason === "unsupported-version"
      ? { kind: "unsupported-version", version: decoded.version }
      : { kind: decoded.reason };
  }
  if (decoded.code.userId !== expectedPeerUserId) {
    return { kind: "wrong-person", scannedUserId: decoded.code.userId };
  }
  if (!expectedSafetyNumber) return { kind: "not-ready" };
  return constantTimeEqual(decoded.code.snValue, expectedSafetyNumber)
    ? { kind: "match" }
    : { kind: "mismatch" };
}
