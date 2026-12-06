/**
 * Handing a sender key to one recipient device.
 *
 * The body of a group message is encrypted ONCE for everyone; this is the one
 * thing that is encrypted per recipient device, inside that device's pairwise
 * ratchet session. That placement is what makes the two checks below possible
 * at all — the pairwise session knows, cryptographically, WHO delivered this.
 *
 * TWO CHECKS, AND NEITHER IS OPTIONAL
 *
 * 1. THE DISTRIBUTOR CANNOT NAME SOMEONE ELSE. A distribution claims a
 *    `(sender_user_id, sender_device_id)` whose chain it is handing over. A
 *    malicious member could claim another member's identity and every message
 *    it later sent would be attributed to them. The claim is therefore checked
 *    against the AUTHENTICATED identity of the pairwise session that carried
 *    it — the one the ratchet proved, not the one the payload asserts.
 *
 * 2. THE GROUP STATE MUST BE ONE WE CAN VERIFY. Every distribution
 *    binds to the group's current state hash. Without this the gateway can
 *    insert a membership-add for a device it controls, and every honest member
 *    dutifully hands the next rotation to the attacker — the group analogue of
 *    the key-substitution attack, which pairwise safety numbers do NOT cover.
 *
 * WHY ONLY THE HEAD IS ACCEPTED
 *
 * A hash from EARLIER in our chain is verifiable — it is in the chain — and
 * accepting it would still be wrong. It names a membership that has since
 * changed, so the key was minted for a group that no longer exists, and after
 * a removal that is exactly the window the protocol closes by making senders stop
 * using the old key. A hash we do NOT hold is refused for the opposite
 * reason: we cannot check it, and "accept what we cannot verify" is the whole
 * attack. The two are reported separately because the answers differ — one
 * waits for the sender to rotate, the other fetches the chain.
 */

import { fromBase64, toBase64 } from "../utils/encoding";
import type { ChainVerdict } from "./groupState";
import type { ChainMember } from "./canonical";
import type { PeerSenderKey } from "./senderKey";

const WIRE_VERSION = 1;

class SenderKeyDistributionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SenderKeyDistributionError";
  }
}

/** What one recipient device is handed, inside its pairwise session. */
export interface SenderKeyDistribution {
  groupId: string;
  epoch: number;
  senderUserId: string;
  senderDeviceId: string;
  chainKey: Uint8Array;
  signingPublicKey: Uint8Array;
  /** Where in the chain this key starts — not always zero after a catch-up. */
  messageNumber: number;
  /** The group state this key was minted for. */
  groupStateHash: Uint8Array;
  /**
   * A private group's log rev the binding was made at: `groupStateHash` is then
   * the MEMBERSHIP hash in force at that rev. Named because a membership hash recurs (a member
   * removed and invited back makes the same set again): without the rev, a receiver that has
   * not read the re-admission yet finds the hash at its EARLIER occurrence, sees the sender
   * leave after it, and refuses as stale the key of a member it is about to read in. Absent
   * for a group of links, whose hashes never recur.
   */
  groupStateRev?: number;
  /**
   * The sender's profile grant for THIS recipient device:
   * `encodeProfileGrant` bytes, absent when the sender gives this device
   * none. It rides here because the pairwise session that carries a sender key
   * is the group's own channel — it reveals no presence the send did not already
   * reveal — and it is judged exactly as the key is: by the identity the session
   * proved, never by the payload.
   */
  profileGrant?: Uint8Array;
}

export function encodeDistribution(distribution: SenderKeyDistribution): string {
  return JSON.stringify({
    v: WIRE_VERSION,
    group_id: distribution.groupId,
    epoch: distribution.epoch,
    sender_user_id: distribution.senderUserId,
    sender_device_id: distribution.senderDeviceId,
    chain_key: toBase64(distribution.chainKey),
    signing_public_key: toBase64(distribution.signingPublicKey),
    message_number: distribution.messageNumber,
    group_state_hash: toBase64(distribution.groupStateHash),
    ...(distribution.groupStateRev !== undefined
      ? { group_state_rev: distribution.groupStateRev }
      : {}),
    ...(distribution.profileGrant ? { profile_grant: toBase64(distribution.profileGrant) } : {}),
  });
}

export function parseDistribution(json: string): SenderKeyDistribution {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new SenderKeyDistributionError("distribution is not valid JSON");
  }
  if (typeof raw !== "object" || raw === null) {
    throw new SenderKeyDistributionError("distribution is not an object");
  }
  const d = raw as Record<string, unknown>;
  if (d.v !== WIRE_VERSION) {
    throw new SenderKeyDistributionError(`unsupported distribution version ${String(d.v)}`);
  }
  return {
    groupId: text(d.group_id, "group_id"),
    epoch: count(d.epoch, "epoch"),
    senderUserId: text(d.sender_user_id, "sender_user_id"),
    senderDeviceId: text(d.sender_device_id, "sender_device_id"),
    chainKey: fromBase64(text(d.chain_key, "chain_key")),
    signingPublicKey: fromBase64(text(d.signing_public_key, "signing_public_key")),
    messageNumber: count(d.message_number, "message_number"),
    groupStateHash: fromBase64(text(d.group_state_hash, "group_state_hash")),
    ...(d.group_state_rev === undefined
      ? {}
      : { groupStateRev: count(d.group_state_rev, "group_state_rev") }),
    ...(d.profile_grant === undefined
      ? {}
      : { profileGrant: fromBase64(text(d.profile_grant, "profile_grant")) }),
  };
}

function text(value: unknown, what: string): string {
  if (typeof value !== "string" || value === "") {
    throw new SenderKeyDistributionError(`distribution ${what} must be a non-empty string`);
  }
  return value;
}

function count(value: unknown, what: string): number {
  if (!Number.isInteger(value) || (value as number) < 0) {
    throw new SenderKeyDistributionError(`distribution ${what} must be a non-negative integer`);
  }
  return value as number;
}

/** Who the pairwise ratchet proved delivered this — never what the payload says. */
interface DeliveredBy {
  userId: string;
  deviceId: string;
}

type AcceptDistributionResult =
  | { ok: true; key: PeerSenderKey }
  /** The payload names a sender other than the one that delivered it. */
  | { ok: false; reason: "identity-mismatch"; detail: string }
  /** It is for a different group than the chain we checked it against. */
  | { ok: false; reason: "wrong-group" }
  /** We hold no verified chain for this group, so nothing can be checked. */
  | { ok: false; reason: "unverified-group-state"; detail: string }
  /** The state it names is behind ours: minted for a membership that changed. */
  | { ok: false; reason: "stale-group-state" }
  /** The state it names is not in our chain at all — fetch, then retry. */
  | { ok: false; reason: "unknown-group-state" }
  /**
   * A private group's log: the membership it names at a rev this device holds is not the one
   * this device holds at that rev. Not "behind" (the rev is applied here) and not stale: a
   * binding no reading of this log makes.
   */
  | { ok: false; reason: "state-mismatch"; detail: string }
  /**
   * The session proves who sent it, and the membership does not include them —
   * a removed member, or an account that was never in this group.
   */
  | { ok: false; reason: "sender-not-a-member"; detail: string };

type Verified = Extract<ChainVerdict, { kind: "verified" }>;

/**
 * The binding judged against a private group's LOG: the membership in force at the
 * rev the key names, and every membership since. Null: the binding holds (the caller still asks
 * that the sender is listed at the head).
 *
 * - A rev past this device's tail is a state it has not read: `unknown-group-state` (parked, the
 *   log read), never stale. This is the re-admission race seen on phones: a member removed
 *   and invited back binds its key to the same membership hash as before its removal, and a
 *   receiver that has not read the accept found that hash at its EARLIER occurrence, saw the
 *   sender leave after it, and refused the key for the whole epoch.
 * - At a rev this device holds, the hash must be the one in force there, and the sender ACCEPTED
 *   in it and in every membership since: a key bound to a membership its sender is not in (an
 *   invitee whose accept has not landed) is not a member's key.
 * - Below the first membership this device holds (it joined later, an anchor reader), the key is
 *   judged from that first membership, when it names the same hash.
 * - A distribution that names no rev (a build before the rev) is judged by its hash at its
 *   LATEST occurrence.
 */
function judgeAtLogRev(
  d: SenderKeyDistribution,
  chain: Verified,
  log: NonNullable<Verified["log"]>,
): AcceptDistributionResult | null {
  const named = toBase64(d.groupStateHash);
  const sender = d.senderUserId;
  const listedAt = (i: number) => chain.membersAt[i].some(m => m.userId === sender);
  let from: number;
  if (d.groupStateRev === undefined) {
    if (named === toBase64(chain.head)) return null;
    from = -1;
    for (let i = chain.hashes.length - 1; i >= 0; i--) {
      if (toBase64(chain.hashes[i]) === named) {
        from = i;
        break;
      }
    }
    if (from < 0) return { ok: false, reason: "unknown-group-state" };
    // As the chain of links: the sender was there at the binding, and must be at every change since.
    from += 1;
  } else {
    const rev = d.groupStateRev;
    // MUTATION: judged by the hash alone — the re-admitted member's key is refused as stale.
    if (rev > log.headRev) return { ok: false, reason: "unknown-group-state" };
    let at = -1;
    for (let i = log.revs.length - 1; i >= 0; i--) {
      if (log.revs[i] <= rev) {
        at = i;
        break;
      }
    }
    if (at < 0) {
      if (chain.hashes.length === 0 || toBase64(chain.hashes[0]) !== named) {
        return { ok: false, reason: "stale-group-state" };
      }
      at = 0;
    } else if (toBase64(chain.hashes[at]) !== named) {
      return {
        ok: false,
        reason: "state-mismatch",
        detail: `rev ${rev} holds another membership here`,
      };
    }
    if (!listedAt(at)) {
      return {
        ok: false,
        reason: "sender-not-a-member",
        detail: `${sender} is not ACCEPTED in the membership in force at rev ${rev}`,
      };
    }
    from = at + 1;
  }
  for (let i = from; i < chain.membersAt.length; i++) {
    if (!listedAt(i)) return { ok: false, reason: "stale-group-state" };
  }
  return null;
}

/**
 * Decide whether a delivered distribution may become a usable sender key.
 *
 * Pure: it takes the verdict of a chain someone else verified rather than
 * verifying one itself, because WHICH account keys that verification used is a
 * security decision that must stay visible at the call site instead of
 * disappearing into here.
 */
export function acceptDistribution(input: {
  distribution: SenderKeyDistribution;
  deliveredBy: DeliveredBy;
  groupId: string;
  chain: ChainVerdict;
  /** This account: judged as the recipient of a key bound to a sibling (see below). */
  selfUserId?: string;
}): AcceptDistributionResult {
  const { distribution: d, deliveredBy, groupId, chain } = input;

  if (d.groupId !== groupId) return { ok: false, reason: "wrong-group" };

  if (d.senderUserId !== deliveredBy.userId || d.senderDeviceId !== deliveredBy.deviceId) {
    return {
      ok: false,
      reason: "identity-mismatch",
      detail: `claims ${d.senderUserId}/${d.senderDeviceId}, delivered by ${deliveredBy.userId}/${deliveredBy.deviceId}`,
    };
  }

  if (chain.kind !== "verified") {
    // Including "empty": a group with no chain has nothing to bind to, and
    // the protocol is explicit that enforcement is only meaningful where a chain
    // exists. Accepting anyway would leave exactly the gap the commitment was
    // built to close.
    return { ok: false, reason: "unverified-group-state", detail: chain.kind };
  }

  const named = toBase64(d.groupStateHash);
  if (chain.log) {
    const judged = judgeAtLogRev(d, chain, chain.log);
    if (judged) return judged;
  } else if (named !== toBase64(chain.head)) {
    const at = chain.hashes.findIndex(h => toBase64(h) === named);
    if (at < 0) {
      const sibling = chain.siblings?.find(s => toBase64(s.hash) === named);
      if (!sibling) return { ok: false, reason: "unknown-group-state" };
      // BOUND TO A VALID SIBLING OF THE CHOSEN CHAIN (a fork the sender lost). Two invitees
      // accept at once; the chain keeps one accept and the other is a signed, valid sibling
      // this device holds. In the seconds before its author learns it lost, its sends are
      // sealed under a key bound to that sibling. Parking such a key for ever lost the
      // message it sealed. It is taken when ALL hold, each judged on links this device
      // verified, never on the payload:
      //  1. the link is a VALID sibling held here (unknown, refused and too-late links never
      //     reach `siblings`);
      //  2. the sender is ACCEPTED in the sibling's state, and is still a member in every
      //     chosen link after the fork point and in the head (the checks below);
      //  3. this account is ACCEPTED in the sibling's state AND in the head, so a branch the
      //     winner never admitted us to widens nobody's keys, and a recipient the head took out
      //     gets nothing.
      type Listed = ReadonlyArray<ChainMember & { status?: string }>;
      const accepted = (ms: Listed, u: string) =>
        ms.some(m => m.userId === u && m.status === "ACCEPTED");
      if (!accepted(sibling.members, d.senderUserId)) {
        return {
          ok: false,
          reason: "sender-not-a-member",
          detail: `${d.senderUserId} is not ACCEPTED in the sibling state the key names`,
        };
      }
      const self = input.selfUserId;
      if (
        self === undefined ||
        !accepted(sibling.members, self) ||
        !accepted(chain.members as Listed, self)
      ) {
        return { ok: false, reason: "stale-group-state" };
      }
      for (let i = sibling.forkIndex + 1; i < chain.membersAt.length; i++) {
        if (!chain.membersAt[i].some(m => m.userId === d.senderUserId)) {
          return { ok: false, reason: "stale-group-state" };
        }
      }
    } else {
      // BOUND TO AN EARLIER LINK OF THIS SAME CHAIN. That is only a problem if
      // the sender stopped being a member somewhere between that link and now —
      // a removed member re-using the key it held is the one thing the protocol binds
      // state into keys to prevent. A member who was there at that link and at
      // every link since has simply not rotated, and an ADDITION to the group
      // does not retire anyone's key.
      //
      // Refusing every earlier head refused exactly that legitimate case: an
      // invitee accepted, the chain grew by one link, and the admin's key —
      // minted at genesis, never rotated because nobody left — was rejected as
      // stale. The invitee sat behind a skeleton until they happened to send
      // something themselves.
      for (let i = at + 1; i < chain.membersAt.length; i++) {
        if (!chain.membersAt[i].some(m => m.userId === d.senderUserId)) {
          return { ok: false, reason: "stale-group-state" };
        }
      }
    }
  }

  // THE SENDER MUST BE SOMEONE THE CHAIN NAMES.
  //
  // The group-state rule is usually read as "do not hand keys to a non-member", and the
  // distribution side enforces that. This is the same rule from the receiving
  // end, and without it the other half buys nothing: a device the membership
  // does not name could hand its sender key to everyone, bound to the current
  // head, and every message it sent afterwards would read as authentic group
  // traffic.
  //
  // The concrete case is REMOVAL. A removed member keeps every pairwise session
  // they ever had — those are between accounts and nothing revokes them — so
  // "removed" would mean only that nobody sends them new keys, while they went
  // on publishing to a group that had voted them out. Binding to the head is
  // what makes this decidable: the head that removed them is the head they must
  // name, and it no longer contains them.
  if (!chain.members.some(m => m.userId === d.senderUserId)) {
    return {
      ok: false,
      reason: "sender-not-a-member",
      detail: `${d.senderUserId} is not in the membership this state records`,
    };
  }

  return {
    ok: true,
    key: {
      groupId: d.groupId,
      senderUserId: d.senderUserId,
      senderDeviceId: d.senderDeviceId,
      epoch: d.epoch,
      chainKey: d.chainKey,
      signingPublicKey: d.signingPublicKey,
      messageNumber: d.messageNumber,
      // A chain handed over at position N has passed nothing yet.
      skipped: [],
    },
  };
}
