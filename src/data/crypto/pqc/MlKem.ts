/**
 * ML-KEM-768 wrapper (NIST FIPS 203)
 *
 * Post-quantum key encapsulation mechanism. Used as the PQ half of every
 * hybrid handshake in the app: a sender encapsulates a shared secret to a
 * recipient's public key, the recipient decapsulates with their secret key,
 * and the resulting 32-byte secret is HKDF-combined with a classical X25519
 * shared secret to derive the actual symmetric key.
 *
 * Sizes (FIPS 203, Table 3, k=3):
 *   public key  1184 bytes
 *   secret key  2400 bytes (expanded form — derive deterministically from a 64-byte seed)
 *   ciphertext  1088 bytes
 *   shared secret  32 bytes
 */

// ML-KEM-768 runs in the native crypto core (libcrux-ml-kem, formally verified). Its keygen from a seed, and every encapsulation, equal what
// @noble/post-quantum computed before it, byte for byte (NIST ACVP vectors).
import {
  mlkem768Decapsulate,
  mlkem768Encapsulate,
  mlkem768EncapsulateDerand,
  mlkem768Keygen,
} from "../core";
import { CryptoCoreError } from "../core/errors";

export const MLKEM_SEED_BYTES = 64;
const MLKEM_PUBLIC_KEY_BYTES = 1184;
export const MLKEM_CIPHERTEXT_BYTES = 1088;

/**
 * The randomness `publicKeyUsable` encapsulates with. Its output is thrown away:
 * only whether the core ACCEPTS the key is asked, so a fixed value is right here.
 */
const PROBE_RANDOMNESS = new Uint8Array(32);

interface MlKemKeyPair {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}

interface MlKemEncapsResult {
  cipherText: Uint8Array;
  sharedSecret: Uint8Array;
}

export class MlKem {
  /** Deterministic keygen from a 64-byte seed. Same seed → same keypair. */
  static keygenFromSeed(seed: Uint8Array): MlKemKeyPair {
    if (seed.length !== MLKEM_SEED_BYTES) {
      throw new Error(`ML-KEM seed must be ${MLKEM_SEED_BYTES} bytes, got ${seed.length}`);
    }
    return mlkem768Keygen(seed);
  }

  /** Encapsulate a fresh 32-byte shared secret to the recipient's public key. */
  static encapsulate(recipientPublicKey: Uint8Array): MlKemEncapsResult {
    if (recipientPublicKey.length !== MLKEM_PUBLIC_KEY_BYTES) {
      throw new Error(
        `ML-KEM public key must be ${MLKEM_PUBLIC_KEY_BYTES} bytes, got ${recipientPublicKey.length}`,
      );
    }
    return mlkem768Encapsulate(recipientPublicKey);
  }

  /**
   * Is this a public key an encapsulation would accept — the right length, and every
   * coefficient reduced mod q (FIPS 203 §7.2's input check)? A verdict, never a throw,
   * for a key a PEER chose (a ratchet header's): judged when
   * it arrives, not discovered at the next send.
   *
   * The check is the core's own (`mlkem.rs` `public_key`, the one every encapsulation
   * runs): the core exports no separate validator, so the deterministic encapsulation
   * is asked and its `InvalidInput` read as "no". A second copy of the modulus check
   * here would be a second place for it to drift.
   */
  static publicKeyUsable(publicKey: Uint8Array): boolean {
    if (!(publicKey instanceof Uint8Array) || publicKey.length !== MLKEM_PUBLIC_KEY_BYTES) {
      return false;
    }
    try {
      mlkem768EncapsulateDerand(publicKey, PROBE_RANDOMNESS);
      return true;
    } catch (err) {
      // Only the core's input refusal is "no": a core that is missing or broken
      // fails as this device's fault, never as every peer's key refused.
      if (err instanceof CryptoCoreError && err.kind === "InvalidInput") return false;
      throw err;
    }
  }

  /** Recover the shared secret from a ciphertext using our secret key. */
  static decapsulate(cipherText: Uint8Array, secretKey: Uint8Array): Uint8Array {
    if (cipherText.length !== MLKEM_CIPHERTEXT_BYTES) {
      throw new Error(
        `ML-KEM ciphertext must be ${MLKEM_CIPHERTEXT_BYTES} bytes, got ${cipherText.length}`,
      );
    }
    return mlkem768Decapsulate(cipherText, secretKey);
  }
}
