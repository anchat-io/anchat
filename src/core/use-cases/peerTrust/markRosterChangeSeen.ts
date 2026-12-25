/**
 * The safety page showed a contact's changed device list: the chat's "new device" notice has
 * nothing more to say about it.
 *
 * Seeing is NOT confirming. The verification row keeps what the user confirmed; only the
 * commitment of the list that was shown is kept beside it (`seen_rc_value`), and the status
 * stays `roster-changed` (the list, the profile and the page still offer to confirm).
 *
 * The commitment is recomputed here, in the transaction, from the roster this device holds —
 * never handed down by the screen — and it is written only when that roster is the version the
 * page drew: a list that moved since was never seen.
 */
import type { Tx } from "@/infrastructure/db";
import type { PeerTrustRepository } from "@/data/repositories/PeerTrustRepository";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { parseRosterBlob } from "@/data/crypto/v2/rosterWire";
import { rosterCommitment } from "@/data/crypto/v2/safetyNumber";
import { derivePeerTrustStatus, peerTrustTopic } from "@/data/crypto/v2/peerTrust";

export type RosterSeenOutcome = "marked" | "already" | "moved" | "not-roster-changed";

export async function markRosterChangeSeen(
  input: { peerUserId: string; shownRosterVersion: number },
  deps: {
    db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
    peerTrust: PeerTrustRepository;
  },
): Promise<RosterSeenOutcome> {
  return deps.db.runInTransaction(async tx => {
    const [anchor, rosterRow, verification] = await Promise.all([
      deps.peerTrust.findAccountIdentity(input.peerUserId, tx),
      deps.peerTrust.findRoster(input.peerUserId, tx),
      deps.peerTrust.findVerification(input.peerUserId, tx),
    ]);
    if (!anchor || !rosterRow || !verification) return "not-roster-changed";
    const roster = parseRosterBlob(rosterRow.roster_blob, rosterRow.account_sig, rosterRow.cosig);
    const { status } = derivePeerTrustStatus({
      current: { peerAccountPublicKey: anchor.account_public_key, roster },
      verified: {
        peerAccountPublicKey: verification.peer_account_public_key,
        rcValue: verification.rc_value,
        rcRosterVersion: verification.rc_roster_version,
        verifiedAt: verification.verified_at,
        seenRcValue: verification.seen_rc_value ?? null,
      },
    });
    // A replaced identity, a verified or unverified contact: nothing here is the notice's.
    // MUTATION: any status marked — the red key-change notice could be cleared by looking.
    if (status.kind !== "roster-changed") return "not-roster-changed";
    if (status.seen) return "already";
    // MUTATION: the version not compared — a list the page never drew is marked seen.
    if (roster.rosterVersion !== input.shownRosterVersion) return "moved";
    await deps.peerTrust.markRosterSeen(
      input.peerUserId,
      toBase64(rosterCommitment(roster).value),
      tx,
    );
    tx.emit(peerTrustTopic(input.peerUserId));
    return "marked";
  });
}
