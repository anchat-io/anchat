/**
 * `I_acct` — the account identity key of protocol.
 *
 * The root of trust for an account. It signs the device roster and each device
 * credential, and it is the key a safety number is computed over. It
 * does NOT ratchet and it is used COLD: sealed-sender certificates are minted
 * by the delegated device key, so nothing warm ever needs it.
 *
 * DERIVED FROM THE SEED, AND NOTHING ELSE
 *
 * The seed (`SeedStorage.loadSeed`) is the one input. The v1 key stack that
 * used to sit beside it (`WalletKeyManager`) is gone; it derived
 * from the same seed on a deliberately different path, and keeping the two
 * apart is what the domain separation below is for.
 *
 * DOMAIN SEPARATION IS THE POINT
 *
 * `I_acct` derives straight from the seed under its own label, NOT from the v1
 * `masterKey`. The requirement is that it shares no key material and no
 * signing oracle with the on-chain wallet key: no wallet-signing UI can be
 * tricked into minting a device credential, and no device credential path can
 * be steered into signing a transaction. Deriving through `masterKey` would
 * put both under one parent for no benefit.
 *
 * The v1 labels are `AnChat-v3-salt` / `AnChat-v3-master` / `identity` /
 * `encryption` / `anchat-pqc-mlkem-v1`. The label below shares no prefix with
 * any of them.
 */

import { verifyEd25519Strict } from "./ed25519Strict";

import { requireHealthyRng } from "../rng/healthCheck";
import { ed25519KeyPairFromSeed, ed25519SignDetached, hkdfSha256 } from "@/data/crypto/core";

/**
 * The account identity's domain-separation label. Changing this string changes every
 * account identity derived from it, which changes every safety number and
 * invalidates every roster signature in existence. It is protocol, not
 * configuration.
 */
const ACCOUNT_IDENTITY_LABEL = "anchat-account-identity-v2";

/** Ed25519 seeds are 32 bytes. */
const ED25519_SEED_BYTES = 32;

export interface AccountIdentityKeyPair {
  /** Ed25519 public key — what a peer verifies a roster signature against. */
  publicKey: Uint8Array;
  /** Ed25519 secret key. Cold: used only to sign rosters and credentials. */
  secretKey: Uint8Array;
}

/**
 * Derive `I_acct` from the BIP-39 seed.
 *
 * Deterministic on purpose, and this is the one place in v2 where derivation
 * is correct rather than dangerous: `I_acct` is a long-lived IDENTITY, not a
 * confidentiality key. Nothing is encrypted to it, so re-deriving it discloses
 * no past traffic — it is what lets a restored seed re-sign a roster and
 * recover the account, and it is why the 12-word backup IS the recovery
 * story.
 *
 * The opposite reasoning applies to prekeys, which are stored and deleted
 * precisely because deriving them WOULD disclose past traffic.
 */
export function deriveAccountIdentity(seed: Uint8Array): AccountIdentityKeyPair {
  if (!(seed instanceof Uint8Array) || seed.length === 0) {
    throw new Error("deriveAccountIdentity: seed must be a non-empty Uint8Array");
  }
  // No RNG involved — this path is deterministic — but the gate is asserted
  // anyway. A device whose entropy source is broken must not be producing an
  // account identity it will then publish and sign rosters with; the roster it
  // signs would carry device keys generated from that same broken source.
  requireHealthyRng();

  return accountIdentityFromIdentitySeed(deriveAccountIdentitySeed(seed));
}

/**
 * The 32-byte Ed25519 seed of `I_acct`, derived from the BIP-39 seed — what the
 * device keeps after the first unlock (`accountIdentityStore.ts`)
 * so a locked phone signs as the account without the BIP-39 seed itself.
 */
export function deriveAccountIdentitySeed(seed: Uint8Array): Uint8Array {
  if (!(seed instanceof Uint8Array) || seed.length === 0) {
    throw new Error("deriveAccountIdentitySeed: seed must be a non-empty Uint8Array");
  }
  requireHealthyRng();
  return hkdfSha256(seed, "", ACCOUNT_IDENTITY_LABEL, ED25519_SEED_BYTES);
}

/** `I_acct` from its own 32-byte Ed25519 seed (`deriveAccountIdentitySeed`). */
export function accountIdentityFromIdentitySeed(identitySeed: Uint8Array): AccountIdentityKeyPair {
  if (identitySeed.length !== ED25519_SEED_BYTES) {
    throw new Error(`account identity seed must be ${ED25519_SEED_BYTES} bytes`);
  }
  const kp = ed25519KeyPairFromSeed(identitySeed);
  return { publicKey: kp.publicKey, secretKey: kp.secretKey };
}

/**
 * Sign a canonical byte string with `I_acct` — rosters and device
 * credentials.
 *
 * Detached signature. The caller passes the ALREADY-canonicalized bytes; this
 * function does not serialize, because a signature over a structure the signer
 * canonicalized differently from the verifier is a signature over nothing.
 */
export function signWithAccountIdentity(
  message: Uint8Array,
  identity: AccountIdentityKeyPair,
): Uint8Array {
  return ed25519SignDetached(message, identity.secretKey);
}

/** Verify a detached `I_acct` signature against an account public key. */
export function verifyAccountIdentitySignature(
  message: Uint8Array,
  signature: Uint8Array,
  publicKey: Uint8Array,
): boolean {
  // Strict (RFC 8032): the roster chain hashes signatures, so two encodings of
  // one signature must never both verify.
  return verifyEd25519Strict(signature, message, publicKey);
}
