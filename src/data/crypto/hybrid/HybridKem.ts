/**
 * Hybrid KEM (X25519 + ML-KEM-768)
 *
 * Combines a classical X25519 ECDH shared secret with a post-quantum ML-KEM
 * shared secret via HKDF-SHA256 into a single 32-byte AEAD key. Used for
 * both 1:1 direct messages and group-key wrapping.
 *
 * Defense-in-depth: an attacker must break BOTH X25519 (Shor on a quantum
 * computer) AND ML-KEM (an as-yet-unknown lattice attack) to recover the
 * AEAD key. The same construction as PQXDH.
 *
 * The combiner is the simple HKDF concatenation `HKDF(x25519_ss || mlkem_ss)`
 * with a domain-separated info string. This is the standard hybrid combiner
 * recommended by NIST SP 800-56C and used in TLS 1.3 hybrid drafts.
 */

import { MlKem } from "../pqc/MlKem";
import { sessionSuiteByte } from "../v2/cipherSuite";
import {
  hkdfSha256,
  randomBytes,
  secretboxOpenOrNull,
  secretboxSeal,
  x25519SharedSecret,
} from "@/data/crypto/core";

/**
 * v2: the cipher suite is one byte of the HKDF
 * `info`, so the AEAD key is a function of it and a seal opened under another
 * suite does not open at all.
 */
const HYBRID_INFO = "anchat-hybrid-kem-v2";
const AEAD_KEY_BYTES = 32;
const X25519_KEY_BYTES = 32;
const NONCE_BYTES = 24;

interface HybridSenderKeys {
  x25519SecretKey: Uint8Array;
  x25519PublicKey: Uint8Array;
}

interface HybridRecipientKeys {
  x25519SecretKey: Uint8Array;
  mlkemSecretKey: Uint8Array;
}

interface HybridRecipientPublicKeys {
  x25519PublicKey: Uint8Array;
  mlkemPublicKey: Uint8Array;
}

/**
 * The bytes that travel from sender to recipient to recover the same AEAD key.
 * `senderX25519PublicKey` is the sender's ephemeral or static X25519 pub —
 * recipient needs it to compute the X25519 ECDH; for direct messages it is
 * the sender's identity X25519 pub, for group-key wrapping it's the wrapper's.
 */
interface HybridEnvelope {
  senderX25519PublicKey: Uint8Array;
  mlkemCiphertext: Uint8Array;
}

/**
 * Compute the X25519 ECDH shared secret: the raw 32-byte output of the core's
 * X25519 (not the HSalsa20-hashed form NaCl's `box.before` returns). HKDF over the
 * concatenation handles the hashing.
 */
function ecdh(secretKey: Uint8Array, publicKey: Uint8Array): Uint8Array {
  if (secretKey.length !== X25519_KEY_BYTES) {
    throw new Error(`X25519 secret key must be ${X25519_KEY_BYTES} bytes`);
  }
  if (publicKey.length !== X25519_KEY_BYTES) {
    throw new Error(`X25519 public key must be ${X25519_KEY_BYTES} bytes`);
  }
  return x25519SharedSecret(secretKey, publicKey);
}

function combine(x25519Ss: Uint8Array, mlkemSs: Uint8Array, suite: number): Uint8Array {
  const ikm = new Uint8Array(x25519Ss.length + mlkemSs.length);
  ikm.set(x25519Ss, 0);
  ikm.set(mlkemSs, x25519Ss.length);
  // Its one caller is the handshake's seal (`bootstrapEnvelope`), a session's
  // object: the seal is made under the handshake's suite, suite 2 included.
  const info = new Uint8Array([...new TextEncoder().encode(HYBRID_INFO), sessionSuiteByte(suite)]);
  return hkdfSha256(ikm, "", info, AEAD_KEY_BYTES);
}

class HybridKem {
  /**
   * Sender side: derive the AEAD key and the envelope to ship.
   */
  static seal(
    sender: HybridSenderKeys,
    recipient: HybridRecipientPublicKeys,
    suite: number,
  ): { aeadKey: Uint8Array; envelope: HybridEnvelope } {
    const x25519Ss = ecdh(sender.x25519SecretKey, recipient.x25519PublicKey);
    const { cipherText: mlkemCiphertext, sharedSecret: mlkemSs } = MlKem.encapsulate(
      recipient.mlkemPublicKey,
    );
    const aeadKey = combine(x25519Ss, mlkemSs, suite);
    return {
      aeadKey,
      envelope: {
        senderX25519PublicKey: sender.x25519PublicKey,
        mlkemCiphertext,
      },
    };
  }

  /**
   * Recipient side: re-derive the AEAD key from our keys and the envelope.
   */
  static open(envelope: HybridEnvelope, recipient: HybridRecipientKeys, suite: number): Uint8Array {
    const x25519Ss = ecdh(recipient.x25519SecretKey, envelope.senderX25519PublicKey);
    const mlkemSs = MlKem.decapsulate(envelope.mlkemCiphertext, recipient.mlkemSecretKey);
    return combine(x25519Ss, mlkemSs, suite);
  }
}

/**
 * Helper: hybrid-encrypt arbitrary bytes for a recipient. Uses XSalsa20-Poly1305
 * (nacl.secretbox) as the AEAD, keyed by the hybrid-derived 32-byte key.
 *
 * Returned shape is what callers ship over the wire:
 *   - nonce (24 bytes)
 *   - ciphertext (plaintext.length + 16-byte Poly1305 tag)
 *   - mlkemCt (1088 bytes)
 *   - senderX25519Pk (32 bytes)
 */
interface HybridSealedMessage {
  nonce: Uint8Array;
  ciphertext: Uint8Array;
  mlkemCiphertext: Uint8Array;
  senderX25519PublicKey: Uint8Array;
}

export function hybridEncrypt(
  plaintext: Uint8Array,
  sender: HybridSenderKeys,
  recipient: HybridRecipientPublicKeys,
  suite: number,
): HybridSealedMessage {
  const { aeadKey, envelope } = HybridKem.seal(sender, recipient, suite);
  const nonce = randomBytes(NONCE_BYTES);
  const ciphertext = secretboxSeal(aeadKey, nonce, plaintext);
  return {
    nonce,
    ciphertext,
    mlkemCiphertext: envelope.mlkemCiphertext,
    senderX25519PublicKey: envelope.senderX25519PublicKey,
  };
}

export function hybridDecrypt(
  sealed: HybridSealedMessage,
  recipient: HybridRecipientKeys,
  suite: number,
): Uint8Array | null {
  const aeadKey = HybridKem.open(
    {
      senderX25519PublicKey: sealed.senderX25519PublicKey,
      mlkemCiphertext: sealed.mlkemCiphertext,
    },
    recipient,
    suite,
  );
  return secretboxOpenOrNull(aeadKey, sealed.nonce, sealed.ciphertext);
}
