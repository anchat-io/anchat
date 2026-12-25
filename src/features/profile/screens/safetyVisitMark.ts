/**
 * Which changed device list a visit to the safety page may mark seen.
 *
 * Decided ONCE per visit, when the page's opening refresh has ended: the list it shows then,
 * if that is a changed list not yet seen, else nothing. A change that lands while the page
 * stays open is never marked by that visit (a page left open in a pocket saw nothing): the
 * chat's notice shows for it on the way back.
 */
import type { PeerTrustStatus } from "@/data/crypto/v2/peerTrust";

/** The version this visit may mark, judged from the status shown when the opening refresh ended. */
export function visitMayMark(status: PeerTrustStatus): number | null {
  return status.kind === "roster-changed" && !status.seen ? status.currentVersion : null;
}

/**
 * Whether to mark now: the visit decided on `latched`, the card is drawn for that same version,
 * and nothing was marked yet in this visit.
 * MUTATION: latched only on a mark — a device that arrives while the page stays open is marked seen.
 */
export function markNow(input: {
  latched: number | null | undefined;
  cardDrawn: boolean;
  shownVersion: number | null;
  marked: boolean;
}): boolean {
  return (
    !input.marked &&
    input.cardDrawn &&
    input.latched !== undefined &&
    input.latched !== null &&
    input.shownVersion === input.latched
  );
}
