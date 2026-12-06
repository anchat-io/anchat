/**
 * The roster proof a handshake to a contact carries: the sender's half.
 *
 * A contact reads this account's roster only through a door we handed it. When it holds
 * no open door of ours — every device that issued them is gone, a full recovery — a device of
 * ours it does not know cannot be judged: no roster read without a door, and the new door is
 * inside the deposit it cannot judge. So a deposit that STARTS A SESSION with a contact (a
 * handshake: the first deposit of a device to that device, the re-hand-over among them) carries
 * the segment of our verified chain the contact lacks: from the version it last said it holds
 * (its hand-over's `holds_roster`, kept as `peer_holds_roster`) to our head. Nothing when it
 * already holds our head; from genesis when it never said.
 *
 * The chain is this device's own, verified by its own review and walked from genesis under the
 * seed's account key (`OwnRosterChain`): never a chain a server served unjudged. The door beside
 * it is the newest live door of ours the contact holds, for a segment past the deposit's
 * classes (the sealer chooses: `DirectMessageCryptoAdapter.sealDepositFor`).
 */
import { DEPOSIT_KIND, depositFits, rosterHandshakeBody } from "@/data/crypto/v2/deposit";
import { ENVELOPE_HANDSHAKE } from "@/data/crypto/v2/directEnvelope";
import { LARGEST_ENVELOPE } from "@/data/crypto/v2/wireSizes.gen";
import type { SignedRoster } from "@/data/crypto/v2/roster";
import { doorProof, linksProof, ROSTER_PROOF_MAX_LINKS } from "@/data/crypto/v2/rosterProof";
import { logger } from "@/infrastructure/logger";
import { readContact, type RecordReader } from "./doorKeeper";
import type { DepositSealer, PreparedRosterProof } from "./interfaces";

export interface RosterProofSourceDeps {
  /** The account records (the contact record), on the read connection. */
  records: RecordReader;
  /** This account's verified chain, oldest first, to the head its review recorded. */
  ownChain(): Promise<readonly SignedRoster[]>;
  /** Minutes, the doors' clock (`expires_min`). */
  nowMin(): number;
}

export function makeRosterProofSource(
  deps: RosterProofSourceDeps,
): Pick<DepositSealer, "rosterProofFor"> {
  return {
    async rosterProofFor(peerUserId): Promise<PreparedRosterProof | null> {
      const contact = await readContact(deps.records, peerUserId);
      // No contact record: nobody this account proves its chain to through a contact door.
      if (!contact) return null;
      const chain = await deps.ownChain();
      if (chain.length === 0) throw new Error("roster proof: this account's own chain is empty");
      const head = chain[chain.length - 1].rosterVersion;
      const floor = contact.peer_holds_roster ?? 0;
      // MUTATION: carried whatever the floor — every new session to a contact costs a class or
      //   more for links it holds.
      if (floor >= head) return null;
      const nowMin = deps.nowMin();
      const live = contact.doors_to_peer
        .filter(d => d.expires_min > nowMin)
        .sort((a, b) => b.expires_min - a.expires_min);
      return {
        links: chain.filter(l => l.rosterVersion > floor),
        doorToken: live[0]?.token ?? null,
        floor,
        head,
      };
    },
  };
}

/**
 * The proof a hand-over carries when its seal must prove our roster (the seal-time
 * rule in `DepositScheduler`): the door it hands, in the door form, whatever the contact last
 * said it holds. The contact has named no other door of ours that outlives the epoch, so this
 * hand-over's door is the one road to our roster it will provably have: it reads `door.keys`
 * through it, walks the chain from the version it holds under the identity it pinned, and
 * judges this device by what that answer lists (`SenderRosters.acceptCarried`, door form).
 * Never the links form: a segment ending at a version in which a removed device of ours was
 * still listed says nothing of the removal; the door's answer is the head. `prepared` is
 * `rosterProofFor`'s answer, read for its floor and head (null: the contact holds our head,
 * `ownHead`).
 * MUTATION: null when the contact holds our head — the hand-over goes as a ratchet, and the
 *   contact, holding no stated door of ours, can never judge it.
 */
export function handedDoorProof(
  prepared: PreparedRosterProof | null,
  doorToken: string,
  ownHead: number,
): PreparedRosterProof {
  return {
    links: [],
    doorToken,
    floor: prepared?.floor ?? ownHead,
    head: prepared?.head ?? ownHead,
  };
}

/** The job refusal of a hand-over whose required proof cannot ride as `0x06`. */
export const ROSTER_PROOF_UNFIT = "roster-proof-unfit";

/**
 * A seal that MUST carry its roster proof (`SealHow.proofRequired`) could not make it `0x06`: the
 * door form does not fit beside the handshake, or the envelope came out as no handshake. Final
 * for that copy (`roster-proof-unfit`): a bare `0x04` would go to a peer that cannot judge it.
 */
export class RosterProofUnfitError extends Error {
  constructor(detail: string) {
    super(`roster proof required and unfit: ${detail}`);
    this.name = "RosterProofUnfitError";
  }
}

/**
 * Whether the door form of `doorToken` fits beside the LARGEST envelope that carries a control
 * (`LARGEST_ENVELOPE`, a handshake under the widest control any suite seals) within the deposit's
 * classes: asked before a hand-over's seal claims a prekey, so a proof that could not
 * ride is refused before anything is spent. A door token is at most `DM_CONTROL_DOOR_TOKEN_MAX`
 * characters, and `dm-control-bounds.test.ts` holds that the longest fits.
 */
export function handedDoorProofFits(
  senderUserId: string,
  senderDeviceId: string,
  doorToken: string,
): boolean {
  const worst = new Uint8Array(LARGEST_ENVELOPE);
  worst[0] = ENVELOPE_HANDSHAKE;
  return depositFits(
    senderUserId,
    senderDeviceId,
    rosterHandshakeBody(doorProof(doorToken), worst),
  );
}

/**
 * A handshake to a contact with this account's roster proof beside it (kind 0x06):
 * the chain segment when it fits the deposit's classes, else the door the contact holds to read
 * it through. Neither fits (a segment past the classes and no door of ours handed to them): the
 * handshake goes as it is (0x04), said by name — the contact judges it by what it holds or reads
 * through a door of ours it has; nothing is truncated. With `required` (a hand-over that must
 * prove our roster), that case is `RosterProofUnfitError` instead.
 */
export function rosterHandshakeOf(
  proof: PreparedRosterProof,
  envelope: Uint8Array,
  senderUserId: string,
  senderDeviceId: string,
  required = false,
): {
  kind: typeof DEPOSIT_KIND.ROSTER_HANDSHAKE | typeof DEPOSIT_KIND.HANDSHAKE;
  body: Uint8Array;
} {
  if (proof.links.length > 0 && proof.links.length <= ROSTER_PROOF_MAX_LINKS) {
    const body = rosterHandshakeBody(linksProof(proof.links), envelope);
    if (depositFits(senderUserId, senderDeviceId, body)) {
      logger.info("delivery.roster_proof_carried", {
        form: "links",
        links: proof.links.length,
        floor: proof.floor,
        head: proof.head,
      });
      return { kind: DEPOSIT_KIND.ROSTER_HANDSHAKE, body };
    }
  }
  if (proof.doorToken) {
    const body = rosterHandshakeBody(doorProof(proof.doorToken), envelope);
    if (depositFits(senderUserId, senderDeviceId, body)) {
      logger.info("delivery.roster_proof_carried", {
        form: "door",
        links: proof.links.length,
        floor: proof.floor,
        head: proof.head,
      });
      return { kind: DEPOSIT_KIND.ROSTER_HANDSHAKE, body };
    }
  }
  // A required proof (`SealHow.proofRequired`) is never dropped: the peer cannot judge a bare
  // handshake, which is the very thing the proof is for.
  // MUTATION: the bare 0x04 for a required proof — the hand-over waits `sender-unknown` for good.
  if (required) {
    throw new RosterProofUnfitError(proof.doorToken ? "door-does-not-fit" : "no-door");
  }
  // MUTATION: the segment cut to what fits — the contact walks from a version it does not hold
  //   and refuses it `version-gap`, with nothing said here.
  logger.warn("delivery.roster_proof_unsent", {
    reason: proof.doorToken ? "door-does-not-fit" : "too-large-and-no-door",
    links: proof.links.length,
    floor: proof.floor,
    head: proof.head,
  });
  return { kind: DEPOSIT_KIND.HANDSHAKE, body: envelope };
}
