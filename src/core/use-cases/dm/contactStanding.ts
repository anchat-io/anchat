/**
 * Where a peer stands with this account for an event only a contact may send (sender rule
 * `contact`, judged by the applier): `wallets`, `wallets.want`, `tier.changed`.
 *
 * Three facts, never two. A friendship by QR: the scanner asked, the shown
 * side accepted and announced its wallet addresses as a new contact. The announcement reached the
 * scanner BEFORE the accept, while it still held the relation `requested_out`; read as "not a
 * contact", it was dropped, and the shown side announces again only when its addresses change. The
 * party this account asked is not a stranger: its accept may still be on its way, and that accept
 * is what settles it. So:
 *
 *   active            an active contact this account has not blocked: the event applies.
 *   awaiting-accept   the party this account asked (`requested_out`), not blocked: the event waits
 *                     for the accept (`contact-pending`), and is refused by name if the relation
 *                     ends instead.
 *   not-a-contact     anyone else (no relation, a request they sent us, a closed one, a co-member
 *                     with no DM, a blocked account, this account itself): refused, as before.
 */
import type { Tx } from "@/infrastructure/db";
import {
  blockedByRecord,
  readContact,
  type ContactBody,
} from "@/infrastructure/delivery/doorKeeper";

export type ContactStanding =
  | { kind: "active"; contact: ContactBody }
  | { kind: "awaiting-accept" }
  | { kind: "not-a-contact" };

export async function contactStanding(
  tx: Tx,
  selfUserId: string,
  peerUserId: string,
): Promise<ContactStanding> {
  if (peerUserId === selfUserId) return { kind: "not-a-contact" };
  const contact = await readContact(tx, peerUserId);
  if (!contact || (await blockedByRecord(tx, peerUserId))) return { kind: "not-a-contact" };
  if (contact.state === "active") return { kind: "active", contact };
  // MUTATION: `requested_out` read as not a contact — an announcement that overtook the accept is
  //   dropped, and the requester never holds the new friend's addresses.
  if (contact.state === "requested_out") return { kind: "awaiting-accept" };
  return { kind: "not-a-contact" };
}
