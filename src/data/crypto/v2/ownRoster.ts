/**
 * What this account's own roster CHAIN says about this device.
 *
 * Our own chain is verified exactly as a peer's is — by `walkChain`, the one
 * rule — because it decides who receives our DM self-copies, our sender keys
 * and our archive keys. A seed holder who could extend our own view of it
 * would be one of our devices.
 *
 * FAIL CLOSED ON REVOCATION
 *
 * This device holds the account seed, so it can always sign an `I_acct`
 * signature. Under the chain rule it can no longer put itself back without a
 * co-signer — but the verdict stays the authority on the device: a removed
 * device reports "revoked" and publishes nothing, whatever it could sign.
 */

import { constantTimeEqual } from "@/data/crypto/utils/encoding";
import type { SignedRoster } from "./roster";
import type { LinkRefusal, WalkResult } from "./rosterChain";

export type OwnRosterVerdict =
  /** No roster published for this account at all — an account with no genesis yet. */
  | { kind: "no-roster" }
  /**
   * This device is on the current roster — under its own KEYS.
   * `listedAs` says whether the roster lists the very credential it presents,
   * or the same keys under another window: a renewal of it, which the review
   * adopts when its walk carried the link that made it, or the window before
   * one it already adopted, seen from an older head.
   */
  | { kind: "current"; rosterVersion: number; listedAs: "presented" | "another-window" }
  /**
   * The account revoked this device. FAIL CLOSED — surface it, publish
   * nothing, and do not re-provision.
   */
  | { kind: "revoked"; rosterVersion: number; revokedAt: string }
  /**
   * The roster lists this device's id under KEYS that are not this device's
   * own. The slot belongs to another key: contacts seal to it
   * under this device's name. FAIL CLOSED, like a revocation — but a
   * different fact, reported as itself.
   */
  | { kind: "displaced"; rosterVersion: number }
  /**
   * A roster exists and names neither this device nor a revocation of it:
   * a device waiting for approval, or one removed and then cleared.
   * `reviewOwnRoster` tells the two apart by what it recorded before.
   */
  | { kind: "missing"; rosterVersion: number }
  /**
   * A served link the chain rule refused. Not ours, or not authorized — the
   * reason says which. Nothing is recorded from it.
   */
  | { kind: "refused"; rosterVersion: number; reason: LinkRefusal }
  /** A DIFFERENT link at a version already recorded: two histories. */
  | { kind: "equivocation"; rosterVersion: number }
  /**
   * Genuinely ours, but OLDER than the version this device already recorded —
   * a lagging read replica, or a gateway replaying an old roster. Not evidence
   * about this device and not a forgery: nothing is recorded from it.
   */
  | { kind: "rolled-back"; rosterVersion: number; recordedVersion: number };

/**
 * Why a device left its account's roster: `left` when the link that
 * took it off is its own (a Forget, an App Lock destruct); `lapsed` when the
 * link revoked it at or after the window the link before listed for it —
 * pruned for disuse; `removed` otherwise. Three facts, never one word.
 */
export type DepartureKind = "removed" | "lapsed" | "left";

/**
 * This device, as it knows itself: the hash of its three keys, and of the
 * credential it presents. Read from local storage, never from a
 * roster.
 */
export interface OwnDeviceKeys {
  /** `deviceKeysHash` of the keys this device holds — what makes a slot its own. */
  keysHash: Uint8Array;
  /** `credentialHash` of the credential it presents today. */
  credHash: Uint8Array;
}

/**
 * Where THIS device stands in a verified roster — by its KEYS, not its id alone.
 *
 * A slot listing this device's keys is this device's, whatever window the
 * entry carries: only the device itself may change its own entry (the chain
 * rule's `credential-replaced`), and a renewal changes only the window. So a
 * renewal of ours that landed while this device never heard the answer — or
 * two of ours raced and the other one won — is still this device, never a
 * displacement (where judging by credential hash made our
 * own renewal final). Keys that differ are someone else's key under our id:
 * `displaced`.
 *
 * Listed with NO local keys to compare is a different fact: a defect on this
 * device (the keys and the credential are written in one transaction), not an
 * attack. It throws rather than report "displaced", which is final — a corrupt
 * store must not brick the device, and two facts must not share one verdict.
 */
export function standingIn(
  roster: SignedRoster,
  deviceId: string,
  own: OwnDeviceKeys | null,
): Extract<OwnRosterVerdict, { kind: "current" | "revoked" | "displaced" | "missing" }> {
  const revoked = roster.revoked.find(r => r.deviceId === deviceId);
  if (revoked) {
    return { kind: "revoked", rosterVersion: roster.rosterVersion, revokedAt: revoked.revokedAt };
  }
  const listed = roster.devices.find(d => d.deviceId === deviceId);
  if (listed) {
    if (!own) {
      throw new Error(
        `standingIn: ${deviceId} is listed but this device holds no credential to compare`,
      );
    }
    if (!constantTimeEqual(listed.keysHash, own.keysHash)) {
      return { kind: "displaced", rosterVersion: roster.rosterVersion };
    }
    return {
      kind: "current",
      rosterVersion: roster.rosterVersion,
      listedAs: constantTimeEqual(listed.credHash, own.credHash) ? "presented" : "another-window",
    };
  }
  return { kind: "missing", rosterVersion: roster.rosterVersion };
}

/** Do these keys (`deviceKeysHash`) belong to this device? */
export function isOwnKeys(keysHash: Uint8Array, own: OwnDeviceKeys | null): boolean {
  return own !== null && constantTimeEqual(keysHash, own.keysHash);
}

/**
 * The verdict for a walk of our own chain. A walk that stopped on a refusal,
 * equivocation or rollback is reported as that — even when links before it
 * were accepted, because the stop is what a human (and the log) needs to read.
 */
export function evaluateOwnWalk(
  walk: WalkResult,
  deviceId: string,
  own: OwnDeviceKeys | null,
): OwnRosterVerdict {
  if (walk.kind === "stopped") {
    const at = walk.at;
    switch (at.kind) {
      case "refused":
        return { kind: "refused", rosterVersion: at.version, reason: at.reason };
      case "equivocation":
        return { kind: "equivocation", rosterVersion: at.version };
      case "rolled-back":
        return {
          kind: "rolled-back",
          rosterVersion: at.servedVersion,
          recordedVersion: at.headVersion,
        };
      case "not-yet":
        // Links before it are ours and judged; the deferred one is judged on a
        // later walk. With nothing accepted at all there is no head
        // to judge — our own genesis dated ahead of the server, which is a
        // fault to surface, not a verdict.
        if (!walk.head) {
          throw new Error(`evaluateOwnWalk: our own genesis is dated ahead (${at.issuedAt})`);
        }
        return standingIn(walk.head.roster, deviceId, own);
      case "unchanged":
      case "extended":
        // walkChain never stops on these; a new ChainStep kind would land here.
        throw new Error(`evaluateOwnWalk: a walk cannot stop on "${at.kind}"`);
    }
  }
  return standingIn(walk.head.roster, deviceId, own);
}
