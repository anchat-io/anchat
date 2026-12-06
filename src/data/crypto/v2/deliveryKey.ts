/**
 * The device delivery key: what a deposit's OUTER seal
 * is sealed to (`deposit.ts`).
 *
 * A HYBRID KEM PAIR OF ITS OWN
 *
 * X25519 and ML-KEM-768, drawn from fresh randomness, independent of the seed
 * and of the device's three identity keys. Reusing the identity X25519 key here
 * would put one secret behind two protocols (the PQXDH legs and the deposit's
 * outer seal), the footgun the protocol rules out for signing and key agreement.
 *
 * IN THE CREDENTIAL AS A COMMITMENT, NOT AS KEYS
 *
 *   delivery_keys_hash = SHA-256( canonical("anchat-delivery-keys-v1", suite, x25519, mlkem) )
 *   key_id             = delivery_keys_hash[0..4]
 *
 * The credential is signed by `I_acct`, which stays cold: it signs at issuance
 * and renewal and never daily. 1216 bytes of keys inside it would grow every
 * sealed handshake by as much and push the first-contact deposit past the size
 * class; the 32-byte commitment costs 36 framed bytes. The keys travel BESIDE the
 * credential wherever it is served with its keys, and every reader checks them
 * against the commitment before using them (`requireDeliveryKeysMatch`).
 *
 * ROTATED WITH THE CREDENTIAL, AND ONLY THEN
 *
 * A renewal commits to a NEW pair (chain rule 4,
 * `renewal-delivery-key-reused`); the device keeps the previous pair for the
 * deposit retention after it adopts the renewal, because a sender with a stale
 * roster still seals to it. The outer layer protects routing metadata only:
 * content keeps the ratchet's forward secrecy inside it.
 */

import { requireHealthyRng } from "../rng/healthCheck";
import { CURRENT_SUITE } from "./cipherSuite";
import { canonicalDeliveryKeys, DELIVERY_KEYS_HASH_BYTES } from "./canonical";
import { MLKEM_PUBLIC_BYTES, X25519_BYTES } from "./pqxdh";
import { mlkem768Keygen, randomBytes, sha256, x25519PublicKey } from "@/data/crypto/core";

const MLKEM_SEED_BYTES = 64;
/** Bytes of the id a deposit names its key by (`deposit.ts` header). */
export const DELIVERY_KEY_ID_BYTES = 4;
/**
 * How long a superseded delivery key is kept after the renewal that replaced
 * it is adopted: a deposit lives at most this long on the server (design S4,
 * `mailbox-prune`), and a sender holding the older roster seals to the older key.
 */
export const DELIVERY_KEY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** One delivery key pair, with the commitment and id it is known by. */
export interface DeliveryKeyPair {
  /** The suite of the credential that commits to it. */
  suite: number;
  x25519Secret: Uint8Array;
  x25519Pub: Uint8Array;
  /** The 64-byte FIPS 203 seed: the stored form of every ML-KEM secret. */
  mlkemSeed: Uint8Array;
  mlkemPub: Uint8Array;
  /** `deliveryKeysHash(suite, x25519Pub, mlkemPub)`. */
  hash: Uint8Array;
  /** `hash[0..4]`. */
  keyId: Uint8Array;
}

/**
 * The keys a device opens deposits with: the current one, and the one the last
 * adopted renewal superseded while it is inside its retention. Never more than
 * two (renewals are far more than the retention apart in use).
 */
export interface DeliveryKeyRing {
  current: DeliveryKeyPair;
  previous: DeliveryKeyPair | null;
}

/** A delivery key that cannot be used, by name. */
export class DeliveryKeyError extends Error {
  readonly reason: "degenerate" | "malformed";
  constructor(reason: "degenerate" | "malformed", message: string) {
    super(`delivery key: ${message} [${reason}]`);
    this.name = "DeliveryKeyError";
    this.reason = reason;
  }
}

/**
 * Delivery keys served beside a credential that do not hash to the commitment
 * the credential carries. Its own fact: the credential is sound, the keys next
 * to it are not the ones `I_acct` signed for, and nothing is sealed to them.
 */
export class DeliveryKeyMismatchError extends Error {
  constructor(what: string) {
    super(
      `${what}: delivery keys do not match the credential's delivery_keys_hash [delivery_keys_mismatch]`,
    );
    this.name = "DeliveryKeyMismatchError";
  }
}

function requireLength(bytes: Uint8Array, length: number, what: string): void {
  if (!(bytes instanceof Uint8Array) || bytes.length !== length) {
    throw new DeliveryKeyError(
      "malformed",
      `${what} must be ${length} bytes, got ${bytes?.length}`,
    );
  }
}

/** The commitment a credential carries for this pair of public keys. */
export function deliveryKeysHash(
  suite: number,
  x25519Pub: Uint8Array,
  mlkemPub: Uint8Array,
): Uint8Array {
  requireLength(x25519Pub, X25519_BYTES, "delivery x25519 public key");
  requireLength(mlkemPub, MLKEM_PUBLIC_BYTES, "delivery ML-KEM public key");
  return sha256(canonicalDeliveryKeys(suite, x25519Pub, mlkemPub));
}

/** The 4 bytes a deposit names its recipient key by. */
export function deliveryKeyId(hash: Uint8Array): Uint8Array {
  requireLength(hash, DELIVERY_KEYS_HASH_BYTES, "delivery_keys_hash");
  return hash.slice(0, DELIVERY_KEY_ID_BYTES);
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/**
 * Throw `DeliveryKeyMismatchError` unless `x25519Pub` and `mlkemPub` are the keys
 * `committed` names. Every reader of keys served beside a credential calls this
 * before sealing anything to them.
 */
export function requireDeliveryKeysMatch(
  committed: Uint8Array,
  suite: number,
  x25519Pub: Uint8Array,
  mlkemPub: Uint8Array,
  what: string,
): void {
  if (!sameBytes(committed, deliveryKeysHash(suite, x25519Pub, mlkemPub))) {
    throw new DeliveryKeyMismatchError(what);
  }
}

/** Rebuild a pair from its two secrets, recomputing what is public. */
export function deliveryKeyFromSecrets(
  suite: number,
  x25519Secret: Uint8Array,
  mlkemSeed: Uint8Array,
): DeliveryKeyPair {
  requireLength(x25519Secret, X25519_BYTES, "delivery x25519 secret");
  requireLength(mlkemSeed, MLKEM_SEED_BYTES, "delivery ML-KEM seed");
  const x25519Pub = x25519PublicKey(x25519Secret);
  const mlkemPub = mlkem768Keygen(mlkemSeed).publicKey;
  const hash = deliveryKeysHash(suite, x25519Pub, mlkemPub);
  return {
    suite,
    x25519Secret,
    x25519Pub,
    mlkemSeed,
    mlkemPub,
    hash,
    keyId: deliveryKeyId(hash),
  };
}

/**
 * Draw a fresh delivery key. `distinctFrom` is the key it will replace, if any:
 * a new key whose id equals the old one's is drawn again (one in 2^32), because
 * the opener picks a key by its id and two keys under one id would leave it to
 * try both.
 */
export function generateDeliveryKey(
  suite: number = CURRENT_SUITE.id,
  distinctFrom: DeliveryKeyPair | null = null,
): DeliveryKeyPair {
  requireHealthyRng();
  for (;;) {
    const pair = deliveryKeyFromSecrets(
      suite,
      randomBytes(X25519_BYTES),
      randomBytes(MLKEM_SEED_BYTES),
    );
    if (!distinctFrom || !sameBytes(pair.keyId, distinctFrom.keyId)) return pair;
  }
}
