/**
 * The membership change a chain link carried, read back from the link itself
 * (rebaseLostLinkAsThisAccount) — pure, so it is tested against real signed
 * links rather than restated.
 */

import { constantTimeEqual } from "@/data/crypto/utils/encoding";
import { groupStateHash, type SignedGroupStateLink } from "@/data/crypto/v2/groupState";

interface MembershipChange {
  add: string[];
  remove: string[];
}

/**
 * What `lost` changed against the state it extended, found among `chain` by
 * hash; null when that state is not in `chain` (this device cannot tell what
 * the link meant, and does not guess).
 */
export function changeOfLink(
  lost: SignedGroupStateLink,
  chain: readonly SignedGroupStateLink[],
): MembershipChange | null {
  const base = chain.find(l => constantTimeEqual(groupStateHash(l), lost.prevStateHash));
  if (!base) return null;
  const before = new Set(base.members.map(m => m.userId));
  const after = new Set(lost.members.map(m => m.userId));
  return {
    add: [...after].filter(id => !before.has(id)),
    remove: [...before].filter(id => !after.has(id)),
  };
}

/**
 * The part of a change the server still agrees with: an add for someone who is
 * a participant now, a removal of someone who is not — so a stale change never
 * undoes a later one.
 */
export function stillAgreed(
  change: MembershipChange,
  currentParticipants: ReadonlySet<string>,
): MembershipChange {
  return {
    add: change.add.filter(id => currentParticipants.has(id)),
    remove: change.remove.filter(id => !currentParticipants.has(id)),
  };
}
