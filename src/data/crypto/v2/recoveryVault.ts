/**
 * The recovery key R and the vault that holds it.
 *
 *   salt      = HKDF-SHA256(seed, info="anchat-recovery-salt-v2", L=16)
 *   K         = Argon2id(normalize(W), salt, kdf_params)
 *   vault_key = HKDF-SHA256(K, info="anchat-recovery-vault-v2",    L=32)
 *   verifier  = HKDF-SHA256(K, info="anchat-recovery-verifier-v2", L=32)
 *   vault     = XSalsa20-Poly1305(vault_key, nonce, R_seed)
 *
 * The server keeps { R_pub, vault, nonce, kdf_params, SHA-256(verifier) } and
 * hands the vault back only to a caller who proves the verifier — so opening it
 * takes the seed (the salt) AND the words (the KDF input). Neither alone does.
 *
 * R IS RANDOM, not derived from the seed or the words: a derived R would let
 * anyone holding both skip the vault entirely, and the vault's throttle is the
 * point.
 *
 * THE KDF IS INJECTED. On a phone it runs natively (the crypto core's Argon2id,
 * `nativeArgon2id`); a JS Argon2id under Hermes (no JIT, no WebAssembly) would
 * freeze the UI for many seconds. There is deliberately no JS fallback on the
 * device — tests pass a JS implementation.
 */

import { CURRENT_SUITE, requireKnownSuite, requireSameSuite, suiteByte } from "./cipherSuite";
import { randomBytes } from "./deviceIdentity";
import { requireHealthyRng } from "../rng/healthCheck";
import {
  ed25519KeyPairFromSeed,
  hkdfSha256,
  secretboxOpenOrNull,
  secretboxSeal,
  sha256,
} from "@/data/crypto/core";

/** XSalsa20-Poly1305's nonce (the vault is a secretbox). */
const SECRETBOX_NONCE_BYTES = 24;

const SALT_INFO = "anchat-recovery-salt-v2";
const VAULT_INFO = "anchat-recovery-vault-v2";
const VERIFIER_INFO = "anchat-recovery-verifier-v2";

/** What the server stores beside the vault, so another phone can derive the same K. */
export interface RecoveryKdfParams {
  alg: "argon2id";
  /** Memory, KiB. */
  m: number;
  /** Passes. */
  t: number;
  /** Lanes. */
  p: number;
  /** Argon2 version (0x13 = 1.3). */
  v: number;
}

/**
 * The floor every new vault is sealed with. 64 MiB, 3 passes, 1 lane: the
 * OWASP-recommended Argon2id profile, and the measured cost on the slowest
 * supported phones is recorded with the device spike. The words carry
 * 66 bits, so the KDF is a multiplier on an already-infeasible search, not the
 * thing standing between an attacker and the vault.
 */
export const RECOVERY_KDF_PARAMS: RecoveryKdfParams = {
  alg: "argon2id",
  m: 65536,
  t: 3,
  p: 1,
  v: 0x13,
};

/**
 * The most a vault's parameters may ask of a phone. The server stores them and
 * hands them back, so they are the server's word: a hostile one could lower
 * them below the floor (cheapening an offline search of a verifier it
 * harvests) or raise them until the phone runs out of memory. Both bounds are
 * checked before the KDF runs.
 */
export const RECOVERY_KDF_CEILING = { m: 1_048_576, t: 10, p: 4 } as const;

export function assertRecoveryKdfParams(params: RecoveryKdfParams): void {
  const floor = RECOVERY_KDF_PARAMS;
  if (params.alg !== "argon2id" || params.v !== floor.v) {
    throw new Error(`recovery vault: unsupported KDF ${params.alg} v${params.v}`);
  }
  for (const k of ["m", "t", "p"] as const) {
    const v = params[k];
    if (!Number.isInteger(v) || v < floor[k] || v > RECOVERY_KDF_CEILING[k]) {
      throw new Error(`recovery vault: KDF parameter ${k}=${v} is outside the allowed range`);
    }
  }
}

/** Argon2id(password, salt, params) → 32 bytes. */
export type Argon2idFn = (
  password: Uint8Array,
  salt: Uint8Array,
  params: RecoveryKdfParams,
) => Promise<Uint8Array>;

export interface RecoveryKeys {
  vaultKey: Uint8Array;
  verifier: Uint8Array;
}

export function recoverySalt(seed: Uint8Array): Uint8Array {
  return hkdfSha256(seed, undefined, SALT_INFO, 16);
}

/** K from the seed and the normalized words, then the two keys the vault needs. */
export async function deriveRecoveryKeys(
  seed: Uint8Array,
  normalizedWords: string,
  params: RecoveryKdfParams,
  kdf: Argon2idFn,
): Promise<RecoveryKeys> {
  assertRecoveryKdfParams(params);
  const password = new TextEncoder().encode(normalizedWords);
  const k = await kdf(password, recoverySalt(seed), params);
  password.fill(0);
  if (k.length !== 32) {
    k.fill(0);
    throw new Error("recovery vault: the KDF returned the wrong length");
  }
  const keys = {
    vaultKey: hkdfSha256(k, undefined, VAULT_INFO, 32),
    verifier: hkdfSha256(k, undefined, VERIFIER_INFO, 32),
  };
  k.fill(0);
  return keys;
}

/** What the server compares against — never the verifier itself. */
export function verifierHash(verifier: Uint8Array): Uint8Array {
  return sha256(verifier);
}

export interface RecoveryKeyPair {
  /** The 32 bytes the vault seals. */
  seed: Uint8Array;
  publicKey: Uint8Array;
  /** The 64-byte secret key (seed ‖ public). */
  secretKey: Uint8Array;
}

export function generateRecoveryKey(): RecoveryKeyPair {
  requireHealthyRng();
  return recoveryKeyFromSeed(randomBytes(32));
}

export function recoveryKeyFromSeed(seed: Uint8Array): RecoveryKeyPair {
  if (seed.length !== 32) throw new Error("recovery key: the seed must be 32 bytes");
  const kp = ed25519KeyPairFromSeed(seed);
  return { seed, publicKey: kp.publicKey, secretKey: kp.secretKey };
}

export interface SealedVault {
  /** `suite(1) ‖ secretbox(suite(1) ‖ R_seed)`: the suite outside, and again inside the box. */
  vault: Uint8Array;
  /** Kept in its own column by the server, so it is not folded into `vault`. */
  nonce: Uint8Array;
}

/**
 * Seal R's seed under the vault key.
 *
 * The cipher suite is written twice: as the first byte
 * of the stored vault, where a reader that does not know it can say so without
 * a key, and again as the first byte of what the box seals, where the vault key
 * authenticates it. The opener compares the two, so the byte the server holds
 * in the open cannot be changed without the box saying so.
 */
export function sealRecoveryVault(recoverySeed: Uint8Array, vaultKey: Uint8Array): SealedVault {
  requireHealthyRng();
  const suite = suiteByte(CURRENT_SUITE.id);
  const nonce = randomBytes(SECRETBOX_NONCE_BYTES);
  const inner = new Uint8Array(1 + recoverySeed.length);
  inner[0] = suite;
  inner.set(recoverySeed, 1);
  const box = secretboxSeal(vaultKey, nonce, inner);
  const vault = new Uint8Array(1 + box.length);
  vault[0] = suite;
  vault.set(box, 1);
  return { vault, nonce };
}

/**
 * Open the vault. A vault that does not open under a key whose verifier the
 * server accepted is a server serving another account's vault, or a corrupt
 * one — never "wrong words" (the verifier already said they were right) — so
 * it throws rather than reporting a guess.
 */
export function openRecoveryVault(sealed: SealedVault, vaultKey: Uint8Array): Uint8Array {
  if (sealed.vault.length < 2) {
    throw new Error("recovery vault: the vault the server returned is too short to hold a suite");
  }
  // Before the box is touched: a vault of a suite this build does not know is the
  // reader's fact (`UnsupportedSuiteError`), and one with none is an older vault
  // (`MissingSuiteError`). Neither is "does not open".
  const outer = requireKnownSuite(sealed.vault[0], "recovery vault");
  const opened = secretboxOpenOrNull(vaultKey, sealed.nonce, sealed.vault.slice(1));
  if (!opened || opened.length !== 33) {
    throw new Error(
      "recovery vault: the vault the server returned does not open under these words",
    );
  }
  requireSameSuite("recovery vault", outer, opened[0]);
  return opened.slice(1);
}
