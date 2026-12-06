/**
 * Handing a freshly minted sender key to every device that must read it.
 *
 * A DISTRIBUTION IS A CONTROL DEPOSIT WHOSE CONTENT IS A KEY
 *
 * This used to seal the key into each device's pairwise session itself and
 * hand the envelopes to a server mailbox. A private group has no server
 * mailbox now: the key travels as a `group.sender-key` control deposit through
 * the member's pair door, and the deposit scheduler seals it for each device
 * just in time, on the session it sends on (`DepositSealer.sealDepositFor`).
 * So this module no longer touches a ratchet at all. It decides WHO is owed
 * the key, and turns the key into the labelled bytes the scheduler seals; two
 * places stepping a ratchet for one key would be the second, weaker sealing
 * path this module used to warn against.
 *
 * THE RECIPIENT LIST COMES FROM THE VERIFIED CHAIN, NOT A PARTICIPANT TABLE
 *
 * Members are taken from a chain this device verified itself, and an
 * unverifiable chain means no distribution at all rather than a distribution
 * to whoever asked.
 *
 * ACCEPTED MEMBERS ONLY
 *
 * An INVITED account is not a reader yet: it holds no door to the members
 * (the introduction runs at its accept) and reads nothing from before it
 * accepted. Its key comes with the first send after the accept link,
 * which moves the head and so mints a new epoch.
 *
 * O(members × devices), AND THAT IS WHY IT IS BACKGROUNDED
 *
 * The backgrounding is scoped precisely: this fan-out runs off the send
 * path, while the stop-using-old-key check that precedes it does not. The send
 * has already minted and is already encrypted by the time this runs.
 */

import {
  LABEL_SENDER_KEY_DISTRIBUTION,
  SENDER_KEY_DISTRIBUTION_SUITE,
  sealLabelled,
} from "@/data/crypto/v2/boundPlaintext";
import { liveDevices } from "@/data/crypto/v2/roster";
import type { ChainVerdict } from "@/data/crypto/v2/groupState";
import type { GroupMemberStatus } from "@/data/crypto/v2/groupStateV4";
import type { GroupMember } from "@/data/crypto/v2/canonical";
import type { SignedRoster } from "@/data/crypto/v2/roster";
import {
  encodeDistribution,
  type SenderKeyDistribution,
} from "@/data/crypto/v2/senderKeyDistribution";
import type { GrantOut } from "@/data/repositories/ProfileKeyRepository";
import type {
  RefusedDevice,
  SealTiming,
  SessionToSave,
} from "@/core/use-cases/messages/encryptDirectMessage";

/**
 * What sealing to a set of devices produces — the pairwise layer's result. A
 * private group's key no longer goes through it (the scheduler seals it); the
 * archive hand-over (public groups) still does, and shares this shape.
 */
export interface SealedToDevices {
  envelopes: Map<string, Uint8Array>;
  sessions: SessionToSave[];
  refused: RefusedDevice[];
  /** Where the sealing's time went — absent from a sealer that does not measure. */
  timing?: SealTiming;
}

/**
 * A profile grant offered for one device: the bytes to seal with
 * the key, and the record to write once the send that carries them COMMITS — never before
 * (a record written while the distribution could still fail said the device held
 * a key it never got, and nothing granted it again).
 */
export interface ProfileGrantOffer {
  bytes: Uint8Array;
  record: GrantOut;
}

export class SenderKeyDistributionRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SenderKeyDistributionRefused";
  }
}

/** One member's verified identity, as this device pinned it. */
export interface MemberTrust {
  userId: string;
  accountPublicKey: Uint8Array;
  roster: SignedRoster;
}

/**
 * A verified chain whose members carry what the v4 link records of them. The
 * recipients are read from `status`; a chain without it cannot say who has
 * accepted, so it does not type-check here rather than reading as "everyone".
 */
export type PrivateGroupChain = Extract<ChainVerdict, { kind: "verified" }> & {
  members: ReadonlyArray<GroupMember & { status: GroupMemberStatus }>;
};

export interface DistributeSenderKeyInput {
  distribution: SenderKeyDistribution;
  /**
   * When set, address ONLY these `userId:deviceId` targets. Used to re-hand a
   * device its key — the members still come from the chain, so a device that
   * left is never addressed.
   */
  onlyDevices?: ReadonlySet<string>;
  /** The chain THIS device verified — the source of truth for membership. */
  chain: PrivateGroupChain | Exclude<ChainVerdict, { kind: "verified" }>;
  nowIso: string;
  nowMs: number;
}

export interface DistributeSenderKeyDeps {
  selfUserId: string;
  selfDeviceId: string;
  /** Server time: a device lapsed by it is handed no key. */
  nowMs: () => number;
  /**
   * Resolves one member's pinned key and verified roster, or null when this
   * device has never verified them. Null is not an error to swallow — it is a
   * member we cannot safely hand a key to, and it is reported.
   */
  trustFor: (userId: string) => Promise<MemberTrust | null>;
  /**
   * The profile grant to hand one target device with the key,
   * or null. A target with a grant gets its OWN plaintext — the
   * grant names its recipient device — and every other target shares the one.
   */
  profileGrantFor?: (target: {
    userId: string;
    deviceId: string;
  }) => Promise<ProfileGrantOffer | null>;
}

export interface DistributeSenderKeyResult {
  /**
   * `userId:deviceId` → the labelled key bytes that device is to be sealed. The
   * scheduler seals them; nothing here is ciphertext, so the caller keeps them
   * under this device's own seal while they wait in the outbox.
   */
  copies: Map<string, Uint8Array>;
  /** Members this device holds no verified trust for, so could not address. */
  unverifiedMembers: string[];
  /**
   * The profile grants that ride a copy. The caller records them in the
   * transaction that commits the send; one whose deposit is then
   * refused is a record for the next thing that owes it to correct.
   */
  profileGrants: GrantOut[];
}

/**
 * The accounts owed a key: the ACCEPTED members of the verified head. One
 * function, so the recipients of a rotation and of a re-hand are one rule.
 */
export function keyRecipients(
  members: ReadonlyArray<{ userId: string; status: GroupMemberStatus }>,
): string[] {
  // MUTATION: every member — an invitee, who holds no door and reads nothing
  // from before it accepted, is handed the key.
  return members.filter(m => m.status === "ACCEPTED").map(m => m.userId);
}

export async function distributeSenderKey(
  input: DistributeSenderKeyInput,
  deps: DistributeSenderKeyDeps,
): Promise<DistributeSenderKeyResult> {
  if (input.chain.kind !== "verified") {
    // Fail closed. A distribution addressed from an unverified membership is
    // the exact shape of the attack the group-state chain exists to stop, and "send it anyway
    // and let recipients decide" does not help: they refuse it (see
    // `acceptDistribution`), so the only outcome is a group that silently
    // stops working while we pretend we tried.
    throw new SenderKeyDistributionRefused(
      `cannot distribute in ${input.distribution.groupId}: group state is ${input.chain.kind}`,
    );
  }

  const copies = new Map<string, Uint8Array>();
  const profileGrants: GrantOut[] = [];
  const unverifiedMembers: string[] = [];
  const labelled = (d: SenderKeyDistribution) =>
    // Nested in its carrier, whose seal names the session's suite.
    sealLabelled(
      LABEL_SENDER_KEY_DISTRIBUTION,
      encodeDistribution(d),
      SENDER_KEY_DISTRIBUTION_SUITE,
    );
  const shared = labelled(input.distribution);
  let addressable = 0;

  for (const userId of keyRecipients(input.chain.members)) {
    // Ourselves included: our other devices read the group on another screen
    // and are addressed from our own verified roster like any member's.
    const trust = await deps.trustFor(userId);
    if (!trust) {
      unverifiedMembers.push(userId);
      continue;
    }
    // Only devices still valid: a lapsed one is listed until its
    // account prunes it, and is handed nothing meanwhile.
    for (const device of liveDevices(trust.roster, deps.nowMs())) {
      // THIS device is skipped: it holds the key already. Our OTHER devices are not.
      if (userId === deps.selfUserId && device.deviceId === deps.selfDeviceId) continue;
      const id = `${userId}:${device.deviceId}`;
      if (input.onlyDevices && !input.onlyDevices.has(id)) continue;
      addressable++;
      const grant = deps.profileGrantFor
        ? await deps.profileGrantFor({ userId, deviceId: device.deviceId })
        : null;
      if (grant) {
        copies.set(id, labelled({ ...input.distribution, profileGrant: grant.bytes }));
        profileGrants.push(grant.record);
      } else {
        copies.set(id, shared);
      }
    }
  }

  if (addressable === 0 && !input.onlyDevices && unverifiedMembers.length > 0) {
    // MINTED A KEY AND REACHED NOBODY.
    //
    // A group of one legitimately has nobody to address. This is the other
    // case: the chain names accepted members and we could address none of
    // them — so the message about to go out is readable by exactly one person,
    // its author. It used to return quietly, and the caller only queues a
    // distribution when there is something to queue: no row, no error, and a
    // send that looked delivered while the recipients sat on `awaiting-key`.
    throw new SenderKeyDistributionRefused(
      `cannot distribute in ${input.distribution.groupId}: no member could be addressed ` +
        `(unverified: ${unverifiedMembers.join(",")})`,
    );
  }

  return { copies, unverifiedMembers, profileGrants };
}
