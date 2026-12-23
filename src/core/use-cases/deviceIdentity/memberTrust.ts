/**
 * What this device holds, verified, about an account's devices — ours or a
 * peer's — read from local tables only.
 *
 * ONE READER FOR BOTH, because the question is the same: "which devices does
 * this account's key vouch for?". What differs is only where the key comes
 * from — a peer's is pinned from a first sighting and verified out of band,
 * ours is derived from the seed — and answering the two in two places is how
 * self ended up excluded from every send.
 *
 * LOCAL ONLY, on purpose. The callers that must see a fresher answer — a send
 * whose peer announced a newer roster, a first message from a device nobody
 * has heard of — decide for themselves whether and when to go to the network.
 * Some of them run inside a sync transaction, where a round trip would hold the
 * write lock (the deadlock `KeyReconcileQueue` was built to prevent).
 */

import type { ReadVia } from "@/infrastructure/db";
import type { OwnRosterRepository } from "@/data/repositories/OwnRosterRepository";
import type { PeerTrustRepository } from "@/data/repositories/PeerTrustRepository";
import type { DepositStanding } from "@/data/repositories/depositStanding";
import { fromBase64 } from "@/data/crypto/utils/encoding";
import { parseRosterBlob } from "@/data/crypto/v2/rosterWire";
import type { MemberTrust } from "@/core/use-cases/groups/distributeSenderKey";
import { ownMemberTrust } from "./ownMemberTrust";

/** This device does not know its own account's devices, even after asking. */
export class OwnRosterNotRecorded extends Error {
  constructor(userId: string) {
    super(
      `own roster for ${userId} is not recorded on this device, so this account's other ` +
        `devices cannot be addressed`,
    );
    this.name = "OwnRosterNotRecorded";
  }
}

export interface LocalMemberTrustDeps {
  selfUserId: string;
  /** Derived from the seed — never fetched, never pinned from the server. */
  selfAccountPublicKey: Uint8Array;
  peerTrust: Pick<PeerTrustRepository, "findAccountIdentity" | "findRoster">;
  ownRoster: Pick<OwnRosterRepository, "find">;
}

/**
 * The account's verified roster and the key that signed it, or null when this
 * device holds none yet. Null is "not known here", never "no devices".
 *
 * `via` is for the two callers the plain read connection fails (`ReadVia`): a
 * judgement made inside a sync transaction, and one made straight after a
 * refresh whose whole point was to change the answer.
 */
export async function localMemberTrust(
  userId: string,
  deps: LocalMemberTrustDeps,
  via?: ReadVia,
  /**
   * The facts a deposit's transaction reads once (`DepositStanding`): when `via` is its
   * transaction, the roster row is the one every other reader of the deposit's open was given.
   */
  standing?: DepositStanding,
): Promise<MemberTrust | null> {
  const once = <T>(whose: "own" | "peer", read: () => Promise<T>): Promise<T> =>
    standing && via !== undefined && via !== "fresh" && standing.answersFor(via)
      ? standing.heldRoster(via, whose, userId, read)
      : read();
  if (userId === deps.selfUserId) {
    const own = await once("own", () => deps.ownRoster.find(userId, via));
    return ownMemberTrust(own, deps.selfAccountPublicKey);
  }
  const [anchor, rosterRow] = await Promise.all([
    deps.peerTrust.findAccountIdentity(userId, via),
    once("peer", () => deps.peerTrust.findRoster(userId, via)),
  ]);
  if (!anchor || !rosterRow) return null;
  // Not re-verified here: a peer roster row exists only because
  // `refreshPeerTrust` verified it against this very anchor before storing it.
  return {
    userId,
    accountPublicKey: fromBase64(anchor.account_public_key),
    roster: parseRosterBlob(rosterRow.roster_blob, rosterRow.account_sig, rosterRow.cosig),
  };
}

/**
 * Our own verified roster for a SEND: re-read from the server once when this
 * device has not recorded it yet, and refused rather than guessed at after.
 *
 * Never "no other devices" by default — that would leave every sibling without
 * a copy, and nobody would ever find out. Fresh reads: a send runs outside any
 * transaction, right after the refresh meant to change the answer.
 */
export async function requireOwnTrust(
  deps: LocalMemberTrustDeps & { refreshOwnRoster: () => Promise<void> },
): Promise<MemberTrust> {
  let own = await localMemberTrust(deps.selfUserId, deps, "fresh");
  if (!own) {
    await deps.refreshOwnRoster();
    own = await localMemberTrust(deps.selfUserId, deps, "fresh");
  }
  if (!own) throw new OwnRosterNotRecorded(deps.selfUserId);
  return own;
}
