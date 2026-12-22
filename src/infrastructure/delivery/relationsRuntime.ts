/**
 * What the screens reach of package C3 (relations and doors) through the infra
 * (`infra.relations`): the DoorKeeper, the presence poller, the contact-door
 * profile reader, the relation decider, and the deps the request / accept / close /
 * block use cases run with.
 *
 * The composition root builds it once the delivery plane and the account
 * records exist for the account; until it does, reaching it throws
 * `RelationsNotWiredError` by name — never a silent no-op.
 */
import type { DoorLiveness } from "./contactLiveness";
import type { DoorKeeper, IntroDoorFinder, ReachOutcome } from "./doorKeeper";
import type { PresenceByDoor } from "./presenceByDoor";
import type { DoorProfiles } from "./doorProfile";
import type { IncomingRequestDeps } from "@/core/use-cases/dm/requestDm";
import type { BlockPersonDeps } from "@/core/use-cases/blocks/blockPerson";
import type { OwnSeal } from "./interfaces";
import type { RelationOf } from "./planeOf";
import type { RefreshPeerTrustResult } from "@/core/use-cases/peerTrust/refreshPeerTrust";
import type { FriendQr } from "@/core/use-cases/friends/friendQr";
import type { FriendQrCheck } from "@/core/use-cases/friends/verifyFriendQr";
import type { DirectMessageCrypto } from "@/infrastructure/crypto/DirectMessageCrypto";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";

export interface RelationsRuntime {
  doors: DoorKeeper;
  presence: PresenceByDoor;
  /** `door.profile` on a contact's door: profile row, tier, handle tag. */
  profiles: DoorProfiles;
  /** C1's `relationOf`, the one decider of where a peer is asked: its door, the account plane, nowhere. */
  relationOf: RelationOf;
  /**
   * A contact's roster refreshed through its door (`door.keys`), with
   * the verdict a `roster.chain` refresh returns; `NoSharedConversationError`
   * (`no-open-door`) when no door can be read through.
   */
  rosterViaDoor: (peerUserId: string) => Promise<RefreshPeerTrustResult>;
  /**
   * Whether a contact is still there: one non-claiming read through its contact doors (closed
   * ones recorded, the next asked; a vanish judged). What a send's recipient is confirmed by.
   */
  contactLiveness: (peerUserId: string) => Promise<DoorLiveness>;
  /** request / accept / close, and the appliers. */
  relation: IncomingRequestDeps;
  block: BlockPersonDeps;
  /**
   * An `active` friend this device holds no open door of is reached again at once
   * (`DoorKeeper.reachNow`): a search or a pair code of them, the Verify screen.
   */
  reconnect: (peerUserId: string) => Promise<ReachOutcome>;
  /** The in-person verification a friend QR carries (`verifyFriendQr.ts`). */
  friendQr: FriendQrVerification;
}

export interface FriendQrVerification {
  /** This account's fingerprint for the code on show; null before its own chain is reviewed. */
  ownFingerprint(): Promise<string | null>;
  /** The scanner's comparison, before the request is written. */
  check(qr: FriendQr): Promise<FriendQrCheck>;
  /** Record the contact as verified (`verifyPeer`); false when this account's identity is not here. */
  markVerified(peerUserId: string): Promise<boolean>;
}

/**
 * A reach of a friend the person asked for (an unblock, a search or a scan of them): it hands
 * a door from this device's pool, so it waits at the person's gate first (`doorReady`), as a
 * request does. Not ready: `DOORS_NOT_READY`, and nothing is read or sent; the callers end it as
 * the reach's other failures ("retry later", "lookup failed").
 */
export async function reachWhenReady(
  keeper: Pick<DoorKeeper, "doorReady" | "reachNow">,
  peerUserId: string,
  finder: IntroDoorFinder | null,
): Promise<ReachOutcome> {
  // MUTATION: no gate — the reach takes from an empty pool in the account's first seconds.
  await keeper.doorReady();
  return keeper.reachNow(peerUserId, finder);
}

export class RelationsNotWiredError extends Error {
  constructor() {
    super("relations-not-wired: the delivery plane is not wired for this account");
    this.name = "RelationsNotWiredError";
  }
}

/**
 * The contact-door profile reader until the composition root builds the
 * relations (with C1's door socket pool as its caller): reading a contact's
 * profile through an unbuilt reader fails by name, never as "nothing known".
 */
export const doorProfilesNotWired: Pick<DoorProfiles, "read"> = {
  read: async () => {
    throw new RelationsNotWiredError();
  },
};

/**
 * Bytes under this device's own seal (the Keychain-held key every own copy is
 * sealed under), for a queued row that must hold a plaintext until its plan
 * step: a profile grant carries a key, which never rests in a row in the clear.
 */
export function ownSealOf(crypto: Pick<DirectMessageCrypto, "sealForSelf" | "openOwn">): OwnSeal {
  return {
    seal: bytes => crypto.sealForSelf(toBase64(bytes)),
    open: async sealed => fromBase64((await crypto.openOwn(sealed)).text),
  };
}
