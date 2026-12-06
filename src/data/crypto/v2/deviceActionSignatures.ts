/**
 * The account actions a seed alone must not be able to take.
 *
 * A session minted from a phished seed can call any API the account can. For
 * the actions that destroy or override — vanishing the account, cancelling a
 * recovery the owner started — the server also demands a signature from a
 * device active in the latest roster: something the seed does not give. Each
 * has its own label, so a signature for one can never be presented as another,
 * nor as a roster co-signature.
 */

import { requireKnownSuite } from "./cipherSuite";
import { canonicalBytes } from "./canonical";
import { randomBytes } from "./deviceIdentity";
import { requireHealthyRng } from "../rng/healthCheck";

/**
 * v4: the suite is the field after the label — the
 * suite of the SIGNING device's credential, which signer and verifier both hold,
 * so it travels in no request of its own and cannot be stripped or swapped.
 */
const LABEL_RECOVERY_CANCEL = "anchat-recovery-cancel-v4";
const LABEL_VANISH = "anchat-vanish-v4";

/**
 * A device refusing a pending recovery, bound to the exact roster it refuses
 * (`pending_hash`), so the signature cancels that recovery and no later one.
 */
export function recoveryCancelBytes(f: {
  suite: number;
  userId: string;
  pendingRosterHash: Uint8Array;
  createdAt: string;
}): Uint8Array {
  return canonicalBytes([
    LABEL_RECOVERY_CANCEL,
    requireKnownSuite(f.suite, "recovery cancel"),
    f.userId,
    f.pendingRosterHash,
    f.createdAt,
  ]);
}

/**
 * A device consenting to erase the account. Bound to the roster version it
 * stands in (a device removed since cannot sign for the account it left), to a
 * single-use nonce, and to a timestamp the server holds within ±5 minutes.
 */
export function vanishBytes(f: {
  suite: number;
  userId: string;
  rosterVersion: number;
  nonce: Uint8Array;
  timestamp: string;
}): Uint8Array {
  return canonicalBytes([
    LABEL_VANISH,
    requireKnownSuite(f.suite, "vanish"),
    f.userId,
    f.rosterVersion,
    f.nonce,
    f.timestamp,
  ]);
}

/** 128 bits: unique per vanish, remembered by the server so a signature is spent once. */
export function drawVanishNonce(): Uint8Array {
  requireHealthyRng();
  return randomBytes(16);
}
