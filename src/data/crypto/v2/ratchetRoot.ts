/**
 * The root ratchet: a DH turn and an ML-KEM turn, together.
 *
 * Every direction change reseeds the chains from a fresh X25519 exchange AND a
 * fresh ML-KEM encapsulation. Both outputs go into one HKDF whose salt is the
 * current root key, so the new root depends on the old one, on a classical
 * secret and on a post-quantum secret — and an adversary has to break all three
 * to follow a session across a turn. That is post-compromise security, and the
 * PQ half is what makes it survive a future quantum adversary rather than only
 * a present one.
 *
 * WHY PER TURN AND NOT PER MESSAGE. ML-KEM encaps/decaps plus a 1.1 KB
 * ciphertext is far heavier than an X25519 operation. Applying it to every
 * message would add ~1 KB to every ciphertext and real CPU on a phone, for
 * healing no faster than the DH ratchet already provides — turns happen at
 * direction changes either way. The protocol adopts the SPQR reasoning here, and this
 * module implements exactly that: symmetric steps between turns, both
 * exchanges at a turn.
 *
 * THE FIRST TURN IS NOT CLASSICAL-ONLY. The responder's initial
 * ML-KEM ratchet key comes out of the handshake, so the initiator has
 * something to encapsulate to on turn one. There is no window of classical
 * evolution and no decision for an implementer to get wrong — this module has
 * no path that produces a root without a KEM leg.
 *
 * NOTHING HERE COMMITS STATE. Both functions are pure: they return the
 * new root and chain key, and the caller persists them only after the message
 * that carried the header authenticates. ML-KEM's implicit rejection makes
 * that mandatory — a forged ciphertext still decapsulates to *a* value instead
 * of failing, so the AEAD tag is the only gate, and state that moved before it
 * would move on garbage.
 */

import { MlKem } from "../pqc/MlKem";
import {
  agree,
  DegenerateAgreementError,
  MLKEM_CIPHERTEXT_BYTES,
  MLKEM_PUBLIC_BYTES,
  X25519_BYTES,
} from "./pqxdh";
import { CHAIN_KEY_BYTES } from "./ratchetChain";
import { hkdfSha256 } from "@/data/crypto/core";

const enc = new TextEncoder();

const ROOT_KEY_BYTES = 32;
/** The header key rotates with the chain it belongs to. */
export const HEADER_KEY_BYTES = 32;

/** The one label the root chain advances under. */
const ROOT_RATCHET_LABEL = "anchat-root-ratchet-v2";

/** A device's current ratchet keys: one classical pair, one PQ pair. */
export interface RatchetKeyPair {
  x25519Secret: Uint8Array;
  x25519Public: Uint8Array;
  /** The 64-byte ML-KEM seed, from which the pair is reconstructed. */
  mlkemSeed: Uint8Array;
  mlkemPublic: Uint8Array;
}

/** The peer's current ratchet public keys, as their last header carried them. */
export interface PeerRatchetPublicKeys {
  x25519Public: Uint8Array;
  mlkemPublic: Uint8Array;
}

interface RootTurn {
  rootKey: Uint8Array;
  chainKey: Uint8Array;
  /**
   * The header key for the chain AFTER this one.
   *
   * It is one turn ahead on purpose. The header that ANNOUNCES a turn has to
   * be readable by a peer that has not processed that turn yet — it is the
   * thing telling them to — so it cannot be encrypted under a key the turn
   * produces. Both sides therefore hold the next chain's header key from the
   * previous turn, which is the Double Ratchet's Header Encryption arrangement.
   */
  nextHeaderKey: Uint8Array;
}

interface SendTurn extends RootTurn {
  /** What the header must carry so the peer can mirror this turn. */
  ratchetPublic: Uint8Array;
  mlkemRatchetPublic: Uint8Array;
  kemCiphertext: Uint8Array;
}

/**
 * A peer's ratchet key that no turn can be made with:
 * an X25519 key whose exchange is degenerate (small order), or an ML-KEM key that
 * fails FIPS 203's input check. The PEER chose it, so it is a fact about their
 * message (`ratchet-key-invalid`, suite 2's name) or, for a key stored before this
 * was judged on receipt, about that one session — never a fault of this device and
 * never a plain `Error` that stops a page or a fan-out.
 */
export class RatchetKeyInvalidError extends Error {
  readonly key: "x25519" | "mlkem";
  constructor(key: "x25519" | "mlkem", message: string) {
    super(message);
    this.name = "RatchetKeyInvalidError";
    this.key = key;
  }
}

/** Is the peer's ML-KEM ratchet key one a turn can encapsulate to? */
export function peerMlkemRatchetKeyUsable(publicKey: Uint8Array): boolean {
  return MlKem.publicKeyUsable(publicKey);
}

/** The ratchet DH, with a degenerate result named as the peer's key. */
function ratchetAgree(secret: Uint8Array, peerPublic: Uint8Array): Uint8Array {
  try {
    return agree("ratchet DH", secret, peerPublic);
  } catch (err) {
    // MUTATION: rethrown as is — a contact's low-order key stops the mailbox page.
    if (err instanceof DegenerateAgreementError) {
      throw new RatchetKeyInvalidError("x25519", err.message);
    }
    throw err;
  }
}

function requireBytes(name: string, value: Uint8Array, expected: number): Uint8Array {
  if (!(value instanceof Uint8Array) || value.length !== expected) {
    throw new Error(
      `ratchetRoot: ${name} must be ${expected} bytes, got ${
        value instanceof Uint8Array ? value.length : typeof value
      }`,
    );
  }
  return value;
}

/** `LP(x) = uint16_len(x) ∥ x`, the framing PQXDH uses for the same reason. */
function lengthPrefixed(value: Uint8Array): Uint8Array {
  const out = new Uint8Array(2 + value.length);
  out[0] = (value.length >>> 8) & 0xff;
  out[1] = value.length & 0xff;
  out.set(value, 2);
  return out;
}

/** Suite 1's root turn: `LP(dh_out) ∥ LP(kem_ss)`, salt RK, label `anchat-root-ratchet-v2`. */
export function deriveRoot(
  currentRootKey: Uint8Array,
  dhOut: Uint8Array,
  kemSharedSecret: Uint8Array,
): RootTurn {
  const ikm = new Uint8Array(2 + dhOut.length + 2 + kemSharedSecret.length);
  ikm.set(lengthPrefixed(dhOut), 0);
  ikm.set(lengthPrefixed(kemSharedSecret), 2 + dhOut.length);

  // Salt is the CURRENT root: the new one is a function of the whole history,
  // so an adversary holding one turn's material cannot jump to a later root.
  const material = hkdfSha256(
    ikm,
    requireBytes("root key", currentRootKey, ROOT_KEY_BYTES),
    enc.encode(ROOT_RATCHET_LABEL),
    ROOT_KEY_BYTES + CHAIN_KEY_BYTES + HEADER_KEY_BYTES,
  );
  return {
    rootKey: material.slice(0, ROOT_KEY_BYTES),
    chainKey: material.slice(ROOT_KEY_BYTES, ROOT_KEY_BYTES + CHAIN_KEY_BYTES),
    nextHeaderKey: material.slice(ROOT_KEY_BYTES + CHAIN_KEY_BYTES),
  };
}

/** The one label suite 2's root chain advances under; the epoch rides in `info`. */
const ROOT_RATCHET_LABEL_SUITE2 = "anchat-root-ratchet-s2-v1";

/**
 * Suite 2's root turn (the epoch secret is
 * mixed at the ROOT, beside the DH output):
 *
 *   RK', CK, NHK = HKDF-SHA256(ikm  = LP(dh_out) ∥ LP(x),
 *                              salt = RK,
 *                              info = "anchat-root-ratchet-s2-v1" ∥ u32be(mix_epoch),
 *                              L    = 96)
 *
 * `x` is the mixed epoch's secret `s_{mix_epoch}` (`pqBraid.ts`), or the zero block
 * when `mix_epoch` is 0: the layout is fixed and the epoch is in `info`, so "nothing
 * mixed" and "epoch e" are two derivations, never two readings of one. The secret is
 * secret if the old root, the DH output or the epoch secret is.
 *
 * Pure, and called by nothing yet: the suite-2 ratchet turns through it. V4
 * (`tests/vectors/suite2-root.json`) holds it.
 */
export function deriveRootSuite2(
  currentRootKey: Uint8Array,
  dhOut: Uint8Array,
  mixEpoch: number,
  x: Uint8Array,
): RootTurn {
  if (!Number.isInteger(mixEpoch) || mixEpoch < 0 || mixEpoch > 0xffffffff) {
    throw new Error(`ratchetRoot: mix_epoch must be a u32, got ${String(mixEpoch)}`);
  }
  // The layout is fixed: an X25519 output and a 32-byte slot, so `LP` never
  // wraps and the encoding stays one-to-one.
  requireBytes("dh output", dhOut, X25519_BYTES);
  requireBytes("epoch secret", x, 32);
  if (mixEpoch === 0 && x.some(b => b !== 0)) {
    // Two facts in one slot: a secret named as "nothing mixed".
    throw new Error("ratchetRoot: mix_epoch 0 carries the zero block, never a secret");
  }
  if (mixEpoch !== 0 && x.every(b => b === 0)) {
    // The mirror: "epoch e mixed" over nothing (a mix_epoch paired with the zero block).
    throw new Error(`ratchetRoot: mix_epoch ${mixEpoch} names an epoch secret, not the zero block`);
  }
  const ikm = new Uint8Array(2 + dhOut.length + 2 + x.length);
  ikm.set(lengthPrefixed(dhOut), 0);
  ikm.set(lengthPrefixed(x), 2 + dhOut.length);
  const info = new Uint8Array(ROOT_RATCHET_LABEL_SUITE2.length + 4);
  info.set(enc.encode(ROOT_RATCHET_LABEL_SUITE2), 0);
  new DataView(info.buffer).setUint32(ROOT_RATCHET_LABEL_SUITE2.length, mixEpoch);
  const material = hkdfSha256(
    ikm,
    requireBytes("root key", currentRootKey, ROOT_KEY_BYTES),
    info,
    ROOT_KEY_BYTES + CHAIN_KEY_BYTES + HEADER_KEY_BYTES,
  );
  return {
    rootKey: material.slice(0, ROOT_KEY_BYTES),
    chainKey: material.slice(ROOT_KEY_BYTES, ROOT_KEY_BYTES + CHAIN_KEY_BYTES),
    nextHeaderKey: material.slice(ROOT_KEY_BYTES + CHAIN_KEY_BYTES),
  };
}

/**
 * Turn because we are about to send in a new direction.
 *
 * `ourNewKeys` is a freshly generated pair — generating it is the caller's, so
 * that key generation stays behind the RNG health check and the secret
 * halves land in the store that owns them.
 */
export function turnOnSend(
  currentRootKey: Uint8Array,
  ourNewKeys: RatchetKeyPair,
  peer: PeerRatchetPublicKeys,
): SendTurn {
  requireBytes("peer mlkem ratchet key", peer.mlkemPublic, MLKEM_PUBLIC_BYTES);
  // A key judged on receipt never fails here; one a session stored before that
  // (an older build) is named, so the send refuses that one device.
  if (!peerMlkemRatchetKeyUsable(peer.mlkemPublic)) {
    throw new RatchetKeyInvalidError(
      "mlkem",
      "ratchetRoot: the peer's ML-KEM ratchet key failed the FIPS 203 input check",
    );
  }
  const { cipherText, sharedSecret } = MlKem.encapsulate(peer.mlkemPublic);
  const dhOut = ratchetAgree(ourNewKeys.x25519Secret, peer.x25519Public);

  return {
    ...deriveRoot(currentRootKey, dhOut, sharedSecret),
    ratchetPublic: requireBytes("our ratchet key", ourNewKeys.x25519Public, X25519_BYTES),
    mlkemRatchetPublic: requireBytes(
      "our mlkem ratchet key",
      ourNewKeys.mlkemPublic,
      MLKEM_PUBLIC_BYTES,
    ),
    kemCiphertext: cipherText,
  };
}

/**
 * Mirror the peer's turn, from the header they sent.
 *
 * The result is HELD, not stored: the AEAD tag of the message
 * carrying this header must pass first. ML-KEM decapsulation cannot tell us the
 * ciphertext was forged — implicit rejection returns a value either way — so a
 * caller that persisted from here would be persisting whatever an attacker
 * sent.
 */
export function turnOnReceive(
  currentRootKey: Uint8Array,
  ourCurrentKeys: RatchetKeyPair,
  peerHeader: { x25519Public: Uint8Array; kemCiphertext: Uint8Array },
): RootTurn {
  requireBytes("peer kem ciphertext", peerHeader.kemCiphertext, MLKEM_CIPHERTEXT_BYTES);
  const { secretKey } = MlKem.keygenFromSeed(ourCurrentKeys.mlkemSeed);
  const sharedSecret = MlKem.decapsulate(peerHeader.kemCiphertext, secretKey);
  const dhOut = ratchetAgree(ourCurrentKeys.x25519Secret, peerHeader.x25519Public);

  return deriveRoot(currentRootKey, dhOut, sharedSecret);
}
