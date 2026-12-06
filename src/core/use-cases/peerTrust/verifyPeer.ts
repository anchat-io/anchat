/**
 * Record that the user verified a contact out of band.
 *
 * THE COMMITMENTS ARE RECOMPUTED HERE, NOT ACCEPTED FROM THE CALLER
 *
 * The screen that runs this already displays a safety number, so passing those
 * values down would have been the shorter route. It would also mean the stored
 * attestation is whatever the UI said it was. Everything downstream — the
 * banner, the "verify before sending" warning, the entire safety-number guarantee — reads
 * these two values and treats them as what the human confirmed. They are
 * therefore derived from the pinned anchor and the accepted roster at the
 * moment of writing, so an attestation can only ever describe key material this
 * device actually holds.
 *
 * BOTH LINES ARE RECORDED TOGETHER because the safety-number screen presents them together. A user
 * who confirms the safety number has verified the account key and nothing more;
 * the roster commitment is the second line of the same screen, and storing only
 * the first would let a device added later inherit a verification it was never
 * part of.
 */

import type { Tx } from "@/infrastructure/db";
import type { PeerTrustRepository } from "@/data/repositories/PeerTrustRepository";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { parseRosterBlob } from "@/data/crypto/v2/rosterWire";
import {
  rosterCommitment,
  safetyNumber,
  type AccountIdentityRef,
} from "@/data/crypto/v2/safetyNumber";
import { peerTrustTopic } from "@/data/crypto/v2/peerTrust";

interface VerifyPeerInput {
  peerUserId: string;
  self: AccountIdentityRef;
  nowIso: string;
}

interface VerifyPeerDeps {
  db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
  peerTrust: PeerTrustRepository;
}

interface VerifyPeerResult {
  snValue: string;
  rcValue: string;
  rosterVersion: number;
}

export async function verifyPeer(
  input: VerifyPeerInput,
  deps: VerifyPeerDeps,
): Promise<VerifyPeerResult> {
  // Through the write connection: a verification follows the refresh that pinned
  // what it records, often at once (a friend scanned in person), and the read
  // connection may not have seen that commit yet.
  const anchor = await deps.peerTrust.findAccountIdentity(input.peerUserId, "fresh");
  const rosterRow = await deps.peerTrust.findRoster(input.peerUserId, "fresh");
  if (!anchor || !rosterRow) {
    // Not recoverable by retrying, and not something to record a partial
    // attestation for. A verification that names no key material would be a
    // green tick with nothing behind it.
    throw new Error(
      `verifyPeer: no identity on file for ${input.peerUserId} — refresh before verifying`,
    );
  }

  if (!anchor.root_hash) {
    // The root is pinned with the first accepted genesis; a key without one
    // was never walked from genesis, and a number over it binds nothing.
    throw new Error(`verifyPeer: no chain root pinned for ${input.peerUserId} — refresh first`);
  }
  const { row, rosterVersion } = attestationOf(input, anchor, anchor.root_hash, rosterRow);
  await deps.db.runInTransaction(async tx => {
    await deps.peerTrust.recordVerification(row, tx);
    tx.emit(peerTrustTopic(input.peerUserId));
  });

  return { snValue: row.sn_value, rcValue: row.rc_value, rosterVersion };
}

/** Why a verification asked for inside another write's transaction was not recorded. */
export type VerificationNotRecorded = "no-self-identity" | "no-identity" | "no-roster" | "no-root";

/**
 * The same verification, recorded IN the caller's transaction: the shown
 * side of a friend QR records it in the transaction that applied the request, so a
 * process killed after that commit cannot leave the contact unverified. What `verifyPeer`
 * throws for is a NAMED non-recording here, never a throw: the request it rides on is applied
 * whatever this answers.
 */
export async function recordVerificationWithin(
  input: { peerUserId: string; self: AccountIdentityRef | null; nowIso: string },
  deps: {
    peerTrust: Pick<
      PeerTrustRepository,
      "findAccountIdentity" | "findRoster" | "recordVerification"
    >;
  },
  tx: Tx,
): Promise<{ recorded: true } | { recorded: false; why: VerificationNotRecorded }> {
  if (!input.self) return { recorded: false, why: "no-self-identity" };
  const anchor = await deps.peerTrust.findAccountIdentity(input.peerUserId, tx);
  if (!anchor) return { recorded: false, why: "no-identity" };
  if (!anchor.root_hash) return { recorded: false, why: "no-root" };
  const rosterRow = await deps.peerTrust.findRoster(input.peerUserId, tx);
  if (!rosterRow) return { recorded: false, why: "no-roster" };
  const { row } = attestationOf(
    { peerUserId: input.peerUserId, self: input.self, nowIso: input.nowIso },
    anchor,
    anchor.root_hash,
    rosterRow,
  );
  await deps.peerTrust.recordVerification(row, tx);
  tx.emit(peerTrustTopic(input.peerUserId));
  return { recorded: true };
}

/** The two commitments over the pinned anchor and the accepted roster, as stored. */
function attestationOf(
  input: VerifyPeerInput,
  anchor: { account_public_key: string },
  rootHash: string,
  rosterRow: { roster_blob: string; account_sig: string; cosig: string | null },
) {
  const roster = parseRosterBlob(rosterRow.roster_blob, rosterRow.account_sig, rosterRow.cosig);
  const sn = safetyNumber(input.self, {
    userId: input.peerUserId,
    accountPublicKey: fromBase64(anchor.account_public_key),
    rootHash: fromBase64(rootHash),
  });
  const rc = rosterCommitment(roster);
  const row = {
    peer_user_id: input.peerUserId,
    sn_value: toBase64(sn.value),
    // What makes `sn_value` checkable later without recomputing it.
    peer_account_public_key: anchor.account_public_key,
    rc_value: toBase64(rc.value),
    rc_roster_version: roster.rosterVersion,
    verified_at: input.nowIso,
  };
  return { row, rosterVersion: roster.rosterVersion };
}

/** Drop a verification the user no longer stands behind. */
export async function unverifyPeer(peerUserId: string, deps: VerifyPeerDeps): Promise<void> {
  await deps.db.runInTransaction(async tx => {
    await deps.peerTrust.clearVerification(peerUserId, tx);
    tx.emit(peerTrustTopic(peerUserId));
  });
}
