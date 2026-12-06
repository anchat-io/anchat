/**
 * The roster half of the group log's claims: the production `KeysClaimRosterVerifier`.
 *
 * A keys claim (an `accept`, a `keys` entry, a rejoin request) and an owner offer carry the
 * member's roster links "from the head the log last recorded (that head link included, so an
 * anchor reader holding only its hash can run the chain rule) to its current head".
 * They are judged here by the ONE chain rule every roster verifier applies (`rosterChain.ts`:
 * `walkChain`, `verifyStandaloneLink`), under the account key the LOG records for the member
 * (never a key the links or a server bring):
 *
 * - no recorded head: the links must walk from the account's genesis (an accept starts from
 *   the head its invite recorded, Rev. 25 #4, handed in as the recorded head);
 * - a recorded head: the first link must BE that head (its version and its hash), its own
 *   signatures verified standalone, and every later link must extend it;
 * - the walk must reach exactly the head the claim names, and every link must name the
 *   member's account;
 * - `shrank`: some link past the recorded head drops a device its predecessor listed (a
 *   revocation, a recovery, a Forget: what lets a rotation inside 7 days);
 * - `recovery_pub` is the walked roster's, `NO_RECOVERY_KEY` read as none (taken from
 *   the roster, never asserted);
 * - with `requireDevice`, the claim's `sig_Idev` by a device the walked head lists, its full
 *   credential holding the keys the roster's entry names (`entryHoldsKeys`: a renewal keeps
 *   the keys), over `keysClaimDeviceMessage`.
 *
 * PURE AND READER-INDEPENDENT. A claim is judged the same by every reader whenever it reads
 * it: nothing here reads a database or a clock-dependent window (a credential's or a roster's
 * expiry would make an anchor reader of next month refuse what a prefix holder accepted). The
 * one clock read is the chain rule's own "not signed in the future" bound (`walkChain`'s
 * `notAfterMs`, the same for every verifier). Staleness against what THIS device holds of a
 * member is judged where the device's own roster is read: the pair-door port's
 * `door.keys` walk (`pairDoors.ts`), which never goes below the head held.
 *
 * STATED RESIDUAL: from a recorded head the revoked-ever set is that link's `revoked` list, so
 * a device id cleared from it long before cannot be told from a new one by this walk alone.
 * The `door.keys` walk (from genesis or the head this device holds) applies the full rule.
 */

import { canonicalBytes, parseCanonical } from "@/data/crypto/v2/canonical";
import { decodeCredential } from "@/data/crypto/v2/credentialWire";
import { verifyEd25519Strict } from "@/data/crypto/v2/ed25519Strict";
import { decodeDeviceProof } from "@/data/crypto/v2/glogMember";
import {
  keysClaimDeviceMessage,
  type KeysClaim,
  type RosterHead,
} from "@/data/crypto/v2/glogState";
import { entryHoldsKeys, rosterLinkHash, type SignedRoster } from "@/data/crypto/v2/roster";
import {
  hasRecoveryKey,
  verifyStandaloneLink,
  walkChain,
  type RosterChainHead,
} from "@/data/crypto/v2/rosterChain";
import { ISSUED_AT_FUTURE_SKEW_MS } from "@/data/crypto/v2/rosterPolicy";
import { parseRosterBlob, serializeRosterBlob } from "@/data/crypto/v2/rosterWire";
import { constantTimeEqual, toBase64 } from "@/data/crypto/utils/encoding";
import type { KeysClaimRosterVerifier, RosterVerdict } from "./ports";

const LINK_LABEL = "anchat-glog-roster-link-v1";

/** One roster link as a claim carries it: its blob as the server stores it, with its two signatures. */
export function encodeRosterLink(link: SignedRoster): Uint8Array {
  return canonicalBytes([LINK_LABEL, serializeRosterBlob(link), link.accountSig, link.cosig]);
}

/** The inverse; throws on anything that is not one (`parseRosterBlob` names the field). */
export function decodeRosterLink(bytes: Uint8Array): SignedRoster {
  const f = parseCanonical(bytes);
  if (f.length !== 4 || new TextDecoder("utf-8", { fatal: true }).decode(f[0]) !== LINK_LABEL) {
    throw new Error("glog roster link: not a roster link");
  }
  const blob = new TextDecoder("utf-8", { fatal: true }).decode(f[1]);
  return parseRosterBlob(blob, toBase64(f[2]), toBase64(f[3]));
}

const refuse = (reason: string): RosterVerdict => ({ ok: false, reason });

export class RosterClaimVerifier implements KeysClaimRosterVerifier {
  /** Server time: the chain rule's bound on a link signed in the future. */
  constructor(private readonly deps: { nowMs: () => number }) {}

  verify(
    claim: KeysClaim,
    ctx: {
      accountPublicKey: Uint8Array;
      previousHead: RosterHead | null;
      requireDevice: boolean;
    },
  ): RosterVerdict {
    const walked = this.walk({
      accountId: claim.record.accountId,
      accountPublicKey: ctx.accountPublicKey,
      rosterLinks: claim.rosterLinks,
      rosterHead: claim.record.rosterHead,
      previous: ctx.previousHead,
    });
    if (!walked.ok) return walked.verdict;
    if (!ctx.requireDevice) return walked.verdict;
    if (!claim.deviceProof) return refuse("GROUP_KEYS_DEVICE_PROOF_MISSING");
    let proof;
    let credential;
    try {
      proof = decodeDeviceProof(claim.deviceProof);
      credential = decodeCredential(proof.credential);
    } catch {
      return refuse("GROUP_KEYS_DEVICE_PROOF_MALFORMED");
    }
    if (credential.userId !== claim.record.accountId || credential.deviceId !== proof.deviceId) {
      return refuse("GROUP_KEYS_DEVICE_NOT_LISTED");
    }
    const entry = walked.head.roster.devices.find(d => d.deviceId === proof.deviceId);
    if (!entry || !entryHoldsKeys(entry, credential)) return refuse("GROUP_KEYS_DEVICE_NOT_LISTED");
    const { deviceProof: _dp, accountSig: _as, ...base } = claim;
    void _dp;
    void _as;
    if (!verifyEd25519Strict(proof.sig, keysClaimDeviceMessage(base), credential.ed25519Pub)) {
      return refuse("GROUP_KEYS_DEVICE_SIGNATURE");
    }
    return walked.verdict;
  }

  verifyRoster(input: {
    accountId: string;
    accountPublicKey: Uint8Array;
    rosterLinks: Uint8Array[];
    rosterHead: RosterHead;
    previous: RosterHead | null;
  }): RosterVerdict {
    return this.walk(input).verdict;
  }

  private walk(input: {
    accountId: string;
    accountPublicKey: Uint8Array;
    rosterLinks: Uint8Array[];
    rosterHead: RosterHead;
    previous: RosterHead | null;
  }):
    | { ok: true; head: RosterChainHead; verdict: RosterVerdict }
    | { ok: false; verdict: RosterVerdict } {
    const no = (reason: string) => ({ ok: false as const, verdict: refuse(reason) });
    if (input.rosterLinks.length === 0) return no("GROUP_ROSTER_LINKS_MISSING");
    let links: SignedRoster[];
    try {
      links = input.rosterLinks.map(decodeRosterLink);
    } catch {
      return no("GROUP_ROSTER_LINK_MALFORMED");
    }
    if (links.some(l => l.userId !== input.accountId)) return no("GROUP_ROSTER_WRONG_ACCOUNT");
    const notAfter = this.deps.nowMs() + ISSUED_AT_FUTURE_SKEW_MS;
    let start: RosterChainHead | null = null;
    let rest = links;
    if (input.previous) {
      const first = links[0];
      if (
        first.rosterVersion !== input.previous.version ||
        !constantTimeEqual(rosterLinkHash(first), input.previous.hash)
      ) {
        return no("GROUP_ROSTER_NOT_FROM_RECORDED_HEAD");
      }
      if (!verifyStandaloneLink(first, input.accountPublicKey)) {
        return no("GROUP_ROSTER_LINK_SIGNATURE");
      }
      start = {
        roster: first,
        hash: rosterLinkHash(first),
        // Not read by `extendChain` (it carries the root through); this walk pins nothing.
        rootHash: new Uint8Array(32),
        revokedEver: new Set(first.revoked.map(r => r.deviceId)),
      };
      rest = links.slice(1);
    }
    const walk = walkChain(start, rest, input.accountId, input.accountPublicKey, null, notAfter);
    if (walk.kind === "stopped") {
      const at = walk.at;
      return no(
        at.kind === "refused"
          ? `GROUP_ROSTER_REFUSED ${at.reason}`
          : at.kind === "not-yet"
            ? "GROUP_ROSTER_NOT_YET"
            : `GROUP_ROSTER_${at.kind.toUpperCase().replace("-", "_")}`,
      );
    }
    const head = walk.head;
    if (
      head.roster.rosterVersion !== input.rosterHead.version ||
      !constantTimeEqual(head.hash, input.rosterHead.hash)
    ) {
      return no("GROUP_ROSTER_HEAD_MISMATCH");
    }
    // A revocation past the recorded head: a device a link's predecessor listed and it does not.
    let shrank = false;
    const walkedFrom = start ? [start.roster, ...walk.accepted] : walk.accepted;
    for (let i = 1; i < walkedFrom.length; i++) {
      const now = new Set(walkedFrom[i].devices.map(d => d.deviceId));
      if (walkedFrom[i - 1].devices.some(d => !now.has(d.deviceId))) shrank = true;
    }
    const recovery = head.roster.recoveryPub;
    return {
      ok: true,
      head,
      verdict: {
        ok: true,
        head: { version: head.roster.rosterVersion, hash: head.hash },
        recoveryPub: hasRecoveryKey(recovery) ? recovery : null,
        deviceIds: head.roster.devices.map(d => d.deviceId).sort(),
        shrank,
      },
    };
  }
}
