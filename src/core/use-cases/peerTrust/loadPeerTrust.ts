/**
 * Assemble everything needed to answer "is this contact verified?".
 *
 * A read. It touches the local database only — the anchor, the roster and the
 * attestation are all already here, put there by `refreshPeerTrust`. Nothing in
 * this path may reach the network: it feeds a banner that renders on every
 * conversation, and a render path that waits on the gateway is a render path
 * that hangs when the gateway is slow.
 *
 * The status is COMPUTED here rather than read from a column. See
 * `derivePeerTrustStatus` for why that is not an implementation detail.
 */

import type { PeerTrustRepository } from "@/data/repositories/PeerTrustRepository";
import { fromBase64 } from "@/data/crypto/utils/encoding";
import { parseRosterBlob } from "@/data/crypto/v2/rosterWire";
import { derivePeerTrustStatus, type PeerTrust } from "@/data/crypto/v2/peerTrust";

interface LoadPeerTrustInput {
  peerUserId: string;
}

interface LoadedPeerTrust extends PeerTrust {
  /**
   * The peer's pinned account key, for the one screen that renders the safety
   * number. Returned rather than the number itself so the 5200-round
   * fingerprint is paid only where the digits are actually shown.
   */
  peerAccountPublicKey: Uint8Array | null;
  /** H(genesis) pinned for the peer — the other half of its safety-number input. */
  peerRootHash: Uint8Array | null;
}

interface LoadPeerTrustDeps {
  peerTrust: PeerTrustRepository;
}

export async function loadPeerTrust(
  input: LoadPeerTrustInput,
  deps: LoadPeerTrustDeps,
): Promise<LoadedPeerTrust> {
  const [anchor, rosterRow, verification] = await Promise.all([
    deps.peerTrust.findAccountIdentity(input.peerUserId),
    deps.peerTrust.findRoster(input.peerUserId),
    deps.peerTrust.findVerification(input.peerUserId),
  ]);

  // Both halves or neither. A pinned anchor without a roster cannot produce a
  // roster commitment, and a roster without an anchor cannot produce a safety
  // number — either way there is nothing to compare and the honest answer is
  // that this peer is not yet known.
  const current =
    anchor && rosterRow
      ? {
          peerAccountPublicKey: anchor.account_public_key,
          roster: parseRosterBlob(rosterRow.roster_blob, rosterRow.account_sig, rosterRow.cosig),
        }
      : null;

  const trust = derivePeerTrustStatus({
    current,
    verified: verification
      ? {
          peerAccountPublicKey: verification.peer_account_public_key,
          rcValue: verification.rc_value,
          rcRosterVersion: verification.rc_roster_version,
          verifiedAt: verification.verified_at,
          seenRcValue: verification.seen_rc_value ?? null,
        }
      : null,
  });

  return {
    ...trust,
    peerAccountPublicKey: anchor ? fromBase64(anchor.account_public_key) : null,
    peerRootHash: anchor?.root_hash ? fromBase64(anchor.root_hash) : null,
  };
}
