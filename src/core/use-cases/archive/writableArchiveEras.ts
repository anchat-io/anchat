import type { ChainMember } from "@/data/crypto/v2/canonical";
import { toBase64 } from "@/data/crypto/utils/encoding";

/**
 * The membership states whose archive keys may still WRITE: the head, and every
 * state before it from which the chain only ADDED members or MOVED ROLES —
 * newest first.
 *
 * An archive key is rotated when membership is
 * removed, so a departing member cannot read the future. Rotation in a public
 * group buys exactly that and nothing else — every member reads the whole past
 * by design, so a member who JOINS is owed the current key, not a new one.
 * Minting on every change instead (what binding to the exact head did) made a
 * key per join: more keys for every reader to ask for, and more wants for
 * holders to answer, protecting nothing.
 *
 * A ROLE CHANGE KEEPS THE ERA. A promotion or a demotion moves the head with the
 * same members: everyone who could read still may, and nobody new can. Closing
 * the era there would rotate the key, and file a new link row, on every
 * promotion — for nothing.
 *
 * WHAT CLOSES AN ERA:
 *  - a member removed or gone, however many were added beside them;
 *  - a link that changes nothing at all — the same members in the same roles (a
 *    device was revoked, and the head is moved precisely so every key rotates
 *    past it);
 *  - a member whose account key changed.
 * Each of those is a reason the next message must not be readable by a key
 * someone no longer entitled holds, so the walk stops at the first of them.
 *
 * `hashes` and `membersAt` index-aligned, oldest first, as the verified chain
 * gives them.
 */
export function writableArchiveEras(chain: {
  hashes: ReadonlyArray<Uint8Array>;
  membersAt: ReadonlyArray<ReadonlyArray<ChainMember>>;
}): string[] {
  const last = chain.hashes.length - 1;
  if (last < 0) return [];
  const eras = [toBase64(chain.hashes[last])];
  for (let at = last; at > 0; at--) {
    if (!eraContinues(chain.membersAt[at - 1], chain.membersAt[at])) break;
    eras.push(toBase64(chain.hashes[at - 1]));
  }
  return eras;
}

/**
 * Every member of `before` is in `after` under the same account key, and the
 * link either added someone or moved a role. A link that keeps every member in
 * the same role is a rekey, and closes the era.
 */
function eraContinues(
  before: ReadonlyArray<ChainMember> | undefined,
  after: ReadonlyArray<ChainMember> | undefined,
): boolean {
  if (!before || !after || after.length < before.length) return false;
  const now = new Map(after.map(m => [m.userId, m]));
  const kept = before.every(m => {
    const still = now.get(m.userId);
    return still !== undefined && sameBytes(still.accountPublicKey, m.accountPublicKey);
  });
  if (!kept) return false;
  if (after.length > before.length) return true;
  // MUTATION: a role-only link read as a rekey — every promotion rotates the key;
  // or a rekey read as role-only — a revoked device keeps reading.
  return before.some(m => now.get(m.userId)!.role !== m.role);
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Whether the era a received key CLAIMS may be believed: a state of this
 * verified chain, and its sender a member of that state or of one after it.
 *
 * The claim decides what the key may write. A member about to leave knows the
 * hash of the state after their departure before they publish it; a key
 * labelled with it would be written with by everyone who stayed, and read by
 * the one who left. Not in our chain yet, or from someone in none of the
 * states from it onward, the claim is not believed — the key is kept readable,
 * never writable.
 *
 * "From it onward", not "in it": an era stays writable across joins, so a
 * member who joined later holds its key legitimately and hands it over (an
 * admission, an answered want). Refusing them made the newcomer mint a key of
 * its own that only it held.
 */
export function eraVouchedFor(
  chain: {
    hashes: ReadonlyArray<Uint8Array>;
    membersAt: ReadonlyArray<ReadonlyArray<ChainMember>>;
  },
  groupStateHash: string,
  senderUserId: string,
): boolean {
  const at = chain.hashes.findIndex(hash => toBase64(hash) === groupStateHash);
  return (
    at >= 0 && chain.membersAt.slice(at).some(state => state.some(m => m.userId === senderUserId))
  );
}
