/**
 * This account, as a member like any other.
 *
 * WHY SELF IS NOT A SPECIAL CASE ANY MORE
 *
 * An account is the set of devices in its signed roster, and every send reaches
 * every one of them — the sender's own other devices included, or the second
 * phone never sees what the first one said. Until now the send paths excluded
 * self outright ("the account has exactly one device"), and the day it had two,
 * a DM send threw on BOTH phones and group keys never crossed between them.
 *
 * So self goes through the same shape every peer does — a verified roster and
 * the account key that signed it — and every fan-out addresses our siblings
 * with no code of its own.
 *
 * THE ANCHOR IS DERIVED, NEVER FETCHED. For a peer the account key is pinned
 * from a first sighting and verified out of band. For ourselves it comes from
 * the seed, so a gateway cannot substitute it, and the stored roster is
 * re-verified against it on every read: a row here is a cache of a checkable
 * fact, and a row that fails the check is corruption, not a peer to distrust.
 */

import type { OwnRosterSeenRow } from "@/data/repositories/OwnRosterRepository";
import { parseRosterBlob } from "@/data/crypto/v2/rosterWire";
import { verifyStandaloneLink } from "@/data/crypto/v2/rosterChain";
import type { MemberTrust } from "@/core/use-cases/groups/distributeSenderKey";

/** Our own stored roster did not verify against our own key. */
export class OwnRosterCorrupt extends Error {
  constructor(userId: string, reason: string) {
    super(`own roster for ${userId} does not verify against this account's key: ${reason}`);
    this.name = "OwnRosterCorrupt";
  }
}

/**
 * Our own verified roster as `MemberTrust`, or null when none is recorded yet.
 *
 * Null means "not recorded yet" — the first roster review has not run on this
 * device. It is NOT "no other devices", and callers must not treat it as an
 * empty set: an empty set would drop our siblings from every send without a
 * word, which is the failure this function exists to end.
 */
export function ownMemberTrust(
  row: OwnRosterSeenRow | null,
  accountPublicKey: Uint8Array,
): MemberTrust | null {
  if (!row?.roster_blob || !row.account_sig) return null;

  const roster = parseRosterBlob(row.roster_blob, row.account_sig, row.cosig);
  if (roster.userId !== row.user_id) {
    throw new OwnRosterCorrupt(row.user_id, `stored roster names ${roster.userId}`);
  }
  // The chain rule ran when the row was written (reviewOwnRoster). This read
  // asks only whether the stored link's own signatures still hold.
  if (!verifyStandaloneLink(roster, accountPublicKey)) {
    throw new OwnRosterCorrupt(row.user_id, "stored roster no longer verifies");
  }

  return { userId: row.user_id, accountPublicKey, roster };
}
