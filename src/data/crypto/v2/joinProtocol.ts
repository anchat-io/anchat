/**
 * Joining an account with the seed: the new device asks, an existing device
 * approves.
 *
 * THE CODE CANNOT BE GROUND
 *
 * The owner confirms a join by picking, on the approving phone, the 6-digit
 * code the new phone shows. Six digits is only a million values, so neither
 * side may be able to choose the code after seeing the other's input:
 *
 *   1. the new device D commits to `nonce_d` (256 bits) inside its signed
 *      request — binding and hiding;
 *   2. the approver A answers with `nonce_a` (256 bits), chosen after D has
 *      committed;
 *   3. D reveals `nonce_d`; A recomputes the commit ITSELF and refuses a
 *      mismatch before it shows any code.
 *
 * The server relays all of it and may check the commit too, but its check
 * means nothing against a hostile server — A's is the one that counts.
 *
 * Every signature here has its own label, so none can be replayed as a roster
 * co-signature or as another action.
 */

import { requireKnownSuite } from "./cipherSuite";
import { canonicalBytes } from "./canonical";
import { randomBytes } from "./deviceIdentity";
import { verifyEd25519Strict } from "./ed25519Strict";
import { requireHealthyRng } from "../rng/healthCheck";
import { constantTimeEqual } from "@/data/crypto/utils/encoding";
import { ed25519SignDetached, sha256 } from "@/data/crypto/core";

/**
 * The request signs the credential wire, whose bytes carry the new device's
 * suite (and the account signed it), so its label does not move. The commit and
 * the code are hashes both phones compute from the credential hash, which
 * carries it as well. The approver's challenge and denial are v4:
 * the suite of the SIGNING device's credential is the field after the label.
 */
const LABEL_JOIN_REQUEST = "anchat-join-request-v3";
const LABEL_JOIN_COMMIT = "anchat-join-commit-v3";
const LABEL_JOIN_CODE = "anchat-join-code-v3";
const LABEL_JOIN_CHALLENGE = "anchat-join-challenge-v4";
const LABEL_JOIN_DENY = "anchat-join-deny-v4";

/** Both nonces are 256 bits: a short `nonce_d` could be brute-forced from its commit. */
const JOIN_NONCE_BYTES = 32;

/** How many codes the approver shows: the real one and two decoys. */
export const JOIN_CODE_CHOICES = 3;

export function drawJoinNonce(): Uint8Array {
  requireHealthyRng();
  return randomBytes(JOIN_NONCE_BYTES);
}

/** `commit = SHA-256(["anchat-join-commit-v3", user_id, credHash(D), nonce_d])`. */
export function joinCommit(userId: string, credHash: Uint8Array, nonceD: Uint8Array): Uint8Array {
  return sha256(canonicalBytes([LABEL_JOIN_COMMIT, userId, credHash, nonceD]));
}

/** Does the revealed `nonce_d` open the commit D signed? Checked by the approver, always. */
export function joinCommitOpens(
  commit: Uint8Array,
  userId: string,
  credHash: Uint8Array,
  nonceD: Uint8Array,
): boolean {
  return constantTimeEqual(commit, joinCommit(userId, credHash, nonceD));
}

/**
 * The 6-digit code both phones show: the first 6 bytes of
 * SHA-256(["anchat-join-code-v3", user_id, credHash(D), nonce_d, nonce_a]),
 * read big-endian, mod 10^6. Six bytes is 48 bits, exact in a JS number, and
 * large enough that the modulo bias (2^48 mod 10^6) is negligible.
 */
export function joinCode(
  userId: string,
  credHash: Uint8Array,
  nonceD: Uint8Array,
  nonceA: Uint8Array,
): string {
  const h = sha256(canonicalBytes([LABEL_JOIN_CODE, userId, credHash, nonceD, nonceA]));
  let n = 0;
  for (let i = 0; i < 6; i++) n = n * 256 + h[i];
  return String(n % 1_000_000).padStart(6, "0");
}

/**
 * The three codes the approver offers: the real one and two decoys, in a
 * random order. Decoys are uniform and distinct, so the position and the
 * values carry nothing about which is real.
 */
export function joinCodeChoices(real: string): string[] {
  requireHealthyRng();
  const codes = new Set<string>([real]);
  while (codes.size < JOIN_CODE_CHOICES) {
    const b = randomBytes(4);
    const n = ((b[0] << 24) >>> 0) + (b[1] << 16) + (b[2] << 8) + b[3];
    codes.add(String(n % 1_000_000).padStart(6, "0"));
  }
  const out = [...codes];
  // Fisher–Yates with rejection-free draws: 3 elements, byte-sized indices.
  for (let i = out.length - 1; i > 0; i--) {
    const j = randomBytes(1)[0] % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** What D signs with its `I_dev` when it asks to join. */
export function joinRequestBytes(f: {
  userId: string;
  deviceId: string;
  /** `encodeCredential` wire bytes, account signature included. */
  credentialBytes: Uint8Array;
  commit: Uint8Array;
  createdAt: string;
}): Uint8Array {
  return canonicalBytes([
    LABEL_JOIN_REQUEST,
    f.userId,
    f.deviceId,
    f.credentialBytes,
    f.commit,
    f.createdAt,
  ]);
}

/** What the approver signs when it answers a request with `nonce_a`. */
export function joinChallengeBytes(f: {
  suite: number;
  userId: string;
  deviceId: string;
  nonceA: Uint8Array;
  createdAt: string;
}): Uint8Array {
  return canonicalBytes([
    LABEL_JOIN_CHALLENGE,
    requireKnownSuite(f.suite, "join challenge"),
    f.userId,
    f.deviceId,
    f.nonceA,
    f.createdAt,
  ]);
}

/** What the approver signs when it denies a request. */
export function joinDenyBytes(f: {
  suite: number;
  userId: string;
  deviceId: string;
  createdAt: string;
}): Uint8Array {
  return canonicalBytes([
    LABEL_JOIN_DENY,
    requireKnownSuite(f.suite, "join denial"),
    f.userId,
    f.deviceId,
    f.createdAt,
  ]);
}

/** Sign with a device's `I_dev` (tweetnacl's 64-byte secret key). */
export function signAsDevice(bytes: Uint8Array, deviceSecretKey: Uint8Array): Uint8Array {
  return ed25519SignDetached(bytes, deviceSecretKey);
}

/** Verify a device signature, RFC 8032 strict like every signature the account rests on. */
export function verifyDeviceSignature(
  signature: Uint8Array,
  bytes: Uint8Array,
  devicePublicKey: Uint8Array,
): boolean {
  return verifyEd25519Strict(signature, bytes, devicePublicKey);
}
