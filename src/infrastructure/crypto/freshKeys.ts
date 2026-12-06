/**
 * Fresh key pairs for the v2 senders, each behind the RNG health check.
 *
 * One place, because a message and a call draw them the same way and a second
 * copy is a second place for the health check to be left out.
 */

import { MlKem } from "@/data/crypto/pqc/MlKem";
import { requireHealthyRng } from "@/data/crypto/rng/healthCheck";
import type { RatchetKeyPair } from "@/data/crypto/v2/ratchetRoot";
import type { OuterSealKeys } from "@/data/crypto/v2/bootstrapEnvelope";
import type { X25519RatchetPair } from "@/data/crypto/v2/ratchetSessionS2";
import { randomBytes, x25519PublicKey } from "@/data/crypto/core";

export function freshX25519(): { secret: Uint8Array; public: Uint8Array } {
  requireHealthyRng();
  const secret = randomBytes(32);
  return { secret, public: x25519PublicKey(secret) };
}

export function freshRatchetKeys(): RatchetKeyPair {
  requireHealthyRng();
  const x25519Secret = randomBytes(32);
  const mlkemSeed = randomBytes(64);
  return {
    x25519Secret,
    x25519Public: x25519PublicKey(x25519Secret),
    mlkemSeed,
    mlkemPublic: MlKem.keygenFromSeed(mlkemSeed).publicKey,
  };
}

/**
 * Suite 2's ratchet pair: X25519 alone. Its ML-KEM keys are the
 * braid's, one per epoch, drawn by the core; drawing an ML-KEM pair per turn here
 * would be suite 1's work for nothing.
 */
export function freshRatchetKeysS2(): X25519RatchetPair {
  const pair = freshX25519();
  return { x25519Secret: pair.secret, x25519Public: pair.public };
}

/** A fresh pair per bootstrap envelope; reuse would link them. */
export function freshOuterSealKeys(): OuterSealKeys {
  const pair = freshX25519();
  return { x25519SecretKey: pair.secret, x25519PublicKey: pair.public };
}
