/**
 * THE PROFILE-ROOT ESCROW.
 *
 * A full loss used to cost the account its profile and every contact's name: `K_p` existed only
 * on devices. Every commit that creates a profile epoch now stores `K_p` sealed to `escrow_kem`,
 * a hybrid X25519 + ML-KEM-768 key derived from `R_seed` — the recovery key the six words open,
 * with the seed — NOT from the seed: a removed device keeps the seed for ever, and a seed-opened
 * escrow would hand it the next epoch's root (the rotation on its removal would protect nothing),
 * and a phished seed plus a dump would read every contact's name.
 *
 * THE KEY. `okm = HKDF-SHA-256(R_seed, salt none, "anchat-profile-escrow-kem-v1", 96)`: the first
 * 32 bytes an X25519 secret, the next 64 an ML-KEM-768 seed `d ‖ z` — byte for byte the group
 * log's `hybrid()` (`glog_keys.rs`) under its own label. It exists only while `R` is open
 * (signup, every recovery) and, at a recovery, in the Keychain between its two moments.
 *
 * THE CERTIFICATE. Its public halves are signed by `R` itself, over the account's id, so a
 * certificate of one account is never another's:
 * `Sign_R(canonicalBytes("anchat-profile-escrow-key-v1", suite, user_id, x25519_pub, mlkem_pub))`.
 * Every device verifies it against the `recovery_pub` its own verified roster chain commits to,
 * before every seal (fail-closed): neither the seed (`I_acct`) nor a device can redirect future
 * escrows to a key of its own.
 *
 * THE SEAL. `sealToKey("anchat-profile-escrow-v1", canonicalBytes(user_id, epoch), escrow_kem,
 * canonicalBytes(label, suite, user_id, epoch, K_p))`, exactly 1536 bytes, randomised (a retry
 * resends the bytes the outbox row stored). `user_id` and `epoch` are bound twice: in the KDF's
 * info (the context) and inside the plaintext with the suite; the opener compares them. The
 * profile version is NOT bound: the escrow is a fact of the epoch.
 */

import {
  hkdfSha256,
  mlkem768PublicKeyFromSeed,
  openWithKey,
  sealToKey,
  x25519PublicKey,
  ed25519Sign,
} from "@/data/crypto/core";
import { CryptoSealMalformedError } from "@/data/crypto/core/errors";
import { constantTimeEqual } from "@/data/crypto/utils/encoding";
import { canonicalBytes, parseCanonical } from "./canonical";
import { CURRENT_SUITE, UnsupportedSuiteError, requireKnownSuite } from "./cipherSuite";
import { verifyEd25519Strict } from "./ed25519Strict";

/** The HKDF `info` of the escrow key. */
export const LABEL_ESCROW_KEM = "anchat-profile-escrow-kem-v1";
/** What `R` signs over the escrow key's public halves. */
export const LABEL_ESCROW_KEY_CERT = "anchat-profile-escrow-key-v1";
/** The seal's label, and the plaintext's first frame. */
export const LABEL_ESCROW_SEAL = "anchat-profile-escrow-v1";
/** The seal's one size (the group log's index-entry class): it says nothing of the account. */
export const ESCROW_SEALED_BYTES = 1536;
/** The suite this build seals the escrow under. */
export const ESCROW_SUITE = CURRENT_SUITE.id;

const X25519_BYTES = 32;
const MLKEM_SEED_BYTES = 64;
const MLKEM_PUB_BYTES = 1184;
const SIG_BYTES = 64;
const ROOT_BYTES = 32;

/** The escrow key's public halves. */
export interface EscrowPublicKey {
  x25519: Uint8Array;
  mlkem: Uint8Array;
}

/** The escrow key in full: what only an open `R` (or the recovery's Keychain item) holds. */
export interface EscrowKey extends EscrowPublicKey {
  x25519Secret: Uint8Array;
  mlkemSeed: Uint8Array;
}

/** The escrow key from `R_seed`. The caller zeroes the secret halves and `R_seed`. */
export function deriveEscrowKey(recoverySeed: Uint8Array): EscrowKey {
  if (recoverySeed.length !== 32) throw new Error("profile escrow: R_seed must be 32 bytes");
  const okm = hkdfSha256(
    recoverySeed,
    undefined,
    LABEL_ESCROW_KEM,
    X25519_BYTES + MLKEM_SEED_BYTES,
  );
  return escrowKeyFromSecrets(okm.slice(0, X25519_BYTES), okm.slice(X25519_BYTES));
}

/** The escrow key from its two stored secret halves (the recovery's Keychain item). */
export function escrowKeyFromSecrets(x25519Secret: Uint8Array, mlkemSeed: Uint8Array): EscrowKey {
  if (x25519Secret.length !== X25519_BYTES || mlkemSeed.length !== MLKEM_SEED_BYTES) {
    throw new Error("profile escrow: the key's secret halves are not 32 + 64 bytes");
  }
  return {
    x25519Secret,
    mlkemSeed,
    x25519: x25519PublicKey(x25519Secret),
    mlkem: mlkem768PublicKeyFromSeed(mlkemSeed),
  };
}

/** The bytes `R` signs. `user_id` is inside: a certificate is one account's. */
export function escrowKeyCertBytes(input: {
  suite: number;
  userId: string;
  pub: EscrowPublicKey;
}): Uint8Array {
  return canonicalBytes([
    LABEL_ESCROW_KEY_CERT,
    input.suite,
    input.userId,
    input.pub.x25519,
    input.pub.mlkem,
  ]);
}

/** `Sign_R` over the certificate bytes, with `R`'s Ed25519 seed (`R_seed`). */
export function signEscrowKey(
  recoverySeed: Uint8Array,
  userId: string,
  pub: EscrowPublicKey,
): Uint8Array {
  return ed25519Sign(recoverySeed, escrowKeyCertBytes({ suite: ESCROW_SUITE, userId, pub }));
}

/**
 * Why a held certificate may not be sealed to (`escrow-key-unverified`), each its own fact. The
 * caller has already ruled out the account having no recovery key (`no-recovery-key`).
 */
export type EscrowKeyRefusal = "shape" | "signature";

/**
 * Fail-closed: the record's exact lengths, and `Sign_R` verified strictly (RFC 8032)
 * under the `recovery_pub` the device's VERIFIED own chain commits to — never a key the record
 * names — over this account's id and the known suite.
 */
export function verifyEscrowKey(input: {
  userId: string;
  recoveryPub: Uint8Array;
  pub: EscrowPublicKey;
  sig: Uint8Array;
}): { ok: true } | { ok: false; reason: EscrowKeyRefusal } {
  if (
    input.pub.x25519.length !== X25519_BYTES ||
    input.pub.mlkem.length !== MLKEM_PUB_BYTES ||
    input.sig.length !== SIG_BYTES ||
    input.recoveryPub.length !== 32
  ) {
    return { ok: false, reason: "shape" };
  }
  const signed = escrowKeyCertBytes({ suite: ESCROW_SUITE, userId: input.userId, pub: input.pub });
  if (!verifyEd25519Strict(input.sig, signed, input.recoveryPub)) {
    return { ok: false, reason: "signature" };
  }
  return { ok: true };
}

const contextOf = (userId: string, epoch: number) => canonicalBytes([userId, epoch]);

/** `K_p` of `epoch`, sealed to the escrow key's public halves. Exactly 1536 bytes. */
export function sealProfileEscrow(input: {
  userId: string;
  epoch: number;
  root: Uint8Array;
  pub: EscrowPublicKey;
  /** Vectors only: the derandomised form of `sealToKey`. */
  seed?: Uint8Array;
}): Uint8Array {
  if (input.root.length !== ROOT_BYTES) throw new Error("profile escrow: K_p must be 32 bytes");
  if (!Number.isSafeInteger(input.epoch) || input.epoch < 1) {
    throw new Error("profile escrow: the epoch must be a positive integer");
  }
  return sealToKey({
    label: LABEL_ESCROW_SEAL,
    context: contextOf(input.userId, input.epoch),
    recipient: { form: "hybrid", x25519Public: input.pub.x25519, mlkemPublic: input.pub.mlkem },
    plaintext: canonicalBytes([
      LABEL_ESCROW_SEAL,
      ESCROW_SUITE,
      input.userId,
      input.epoch,
      input.root,
    ]),
    classBytes: ESCROW_SEALED_BYTES,
    seed: input.seed,
  });
}

/**
 * What opening an escrow came to: the root, or the named reason it is not one. The
 * suite this build cannot read is NOT here: it is thrown as `UnsupportedSuiteError`, by name
 * (`escrow-unsupported-suite`: the opening key is kept and the app must be updated).
 */
export type EscrowOpening =
  | { ok: true; root: Uint8Array }
  | { ok: false; reason: "escrow-malformed" | "escrow-not-mine" | "escrow-bound-mismatch" };

/**
 * The escrow's half: open with the kept secret halves, then compare the sealed suite,
 * `user_id` and `epoch` with the row's and this device's own expectation. `{ mine: false }` is
 * `escrow-not-mine` (sealed to another key, or altered: a key that does not open it cannot tell
 * which), never "malformed". The proof that the root opens the PUBLISHED profile is the
 * caller's (`K_full(e)` through the reader rule).
 */
export function openProfileEscrow(input: {
  userId: string;
  epoch: number;
  suite: number;
  sealed: Uint8Array;
  key: Pick<EscrowKey, "x25519Secret" | "mlkemSeed">;
}): EscrowOpening {
  // The row's suite first, by name: a suite this build cannot read is a fact about the build.
  requireKnownSuite(input.suite, "profile escrow");
  if (input.suite !== ESCROW_SUITE) throw new UnsupportedSuiteError(input.suite, "profile escrow");
  if (input.sealed.length !== ESCROW_SEALED_BYTES || input.sealed[0] !== input.suite) {
    return { ok: false, reason: "escrow-malformed" };
  }
  let opened;
  try {
    opened = openWithKey({
      label: LABEL_ESCROW_SEAL,
      context: contextOf(input.userId, input.epoch),
      key: { form: "hybrid", x25519Secret: input.key.x25519Secret, mlkemSeed: input.key.mlkemSeed },
      sealed: input.sealed,
    });
  } catch (e) {
    if (e instanceof CryptoSealMalformedError) return { ok: false, reason: "escrow-malformed" };
    throw e;
  }
  if (!opened.mine) return { ok: false, reason: "escrow-not-mine" };
  let fields: Uint8Array[];
  try {
    fields = parseCanonical(opened.plaintext);
  } catch {
    return { ok: false, reason: "escrow-malformed" };
  }
  if (fields.length !== 5) return { ok: false, reason: "escrow-malformed" };
  const [label, suite, userId, epoch, root] = fields;
  const text = (b: Uint8Array) => new TextDecoder().decode(b);
  if (text(label) !== LABEL_ESCROW_SEAL || root.length !== ROOT_BYTES) {
    return { ok: false, reason: "escrow-malformed" };
  }
  if (
    text(suite) !== String(input.suite) ||
    !constantTimeEqual(userId, new TextEncoder().encode(input.userId)) ||
    text(epoch) !== String(input.epoch)
  ) {
    return { ok: false, reason: "escrow-bound-mismatch" };
  }
  return { ok: true, root };
}
