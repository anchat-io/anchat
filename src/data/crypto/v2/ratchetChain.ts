import { hkdfSha256, hmacSha256 } from "@/data/crypto/core";
/**
 * The symmetric half of the ratchet: chain keys, message keys, and the AEAD
 * material derived from them.
 *
 * One step of the classical Double Ratchet, and nothing else. The DH and
 * ML-KEM turns that reseed these chains are the root ratchet's; the state
 * machine that decides when to turn, what to skip and what to persist is the
 * session's. This file is the KDF, so that every other part can be argued
 * about without re-deriving what a chain step is.
 *
 * NONCE REUSE IS KEY REUSE, BY CONSTRUCTION
 *
 * The encryption key and the 192-bit nonce are derived TOGETHER from the
 * message key with one labeled HKDF. A random nonce alongside a possibly
 * reused key is the failure this removes: here the nonce is a pure function of
 * a message key that the chain never produces twice, so "no nonce reuse" is a
 * property of the chain rather than a promise about a random number generator.
 *
 * SEPARATE LABELS, ONE CHAIN. The next chain key and the message key come from
 * the same chain key under different constants (`0x02` / `0x01`, the Double
 * Ratchet's own convention). Deriving them with the same input would make a
 * message key usable as the next chain key — one compromised message would
 * hand over the rest of the chain, which is exactly what forward secrecy is
 * for.
 */

const enc = new TextEncoder();

export const CHAIN_KEY_BYTES = 32;
const MESSAGE_KEY_BYTES = 32;
/** XSalsa20-Poly1305, the AEAD the protocol locks in. */
const AEAD_KEY_BYTES = 32;
export const AEAD_NONCE_BYTES = 24;

/** Double Ratchet constants: the chain advances under 0x02, keys come off 0x01. */
const CHAIN_STEP_CONSTANT = new Uint8Array([0x02]);
const MESSAGE_KEY_CONSTANT = new Uint8Array([0x01]);

/** The one label that turns a message key into (key, nonce). */
const AEAD_LABEL = "anchat-msg-aead-v2";

function requireChainKey(name: string, value: Uint8Array): Uint8Array {
  if (!(value instanceof Uint8Array) || value.length !== CHAIN_KEY_BYTES) {
    throw new Error(
      `ratchetChain: ${name} must be ${CHAIN_KEY_BYTES} bytes, got ${
        value instanceof Uint8Array ? value.length : typeof value
      }`,
    );
  }
  return value;
}

interface ChainStep {
  /** The chain key to store in place of the one stepped. */
  nextChainKey: Uint8Array;
  /** The key for exactly one message. */
  messageKey: Uint8Array;
}

/**
 * Advance a symmetric chain by one message.
 *
 * The caller replaces its stored chain key with `nextChainKey` — but only
 * after the message that used `messageKey` authenticated. Stepping a
 * stored chain on an unauthenticated header is the desync DoS that rule
 * exists to close.
 */
export function stepChain(chainKey: Uint8Array): ChainStep {
  requireChainKey("chain key", chainKey);
  return {
    nextChainKey: hmacSha256(chainKey, CHAIN_STEP_CONSTANT),
    messageKey: hmacSha256(chainKey, MESSAGE_KEY_CONSTANT),
  };
}

interface AeadMaterial {
  key: Uint8Array;
  nonce: Uint8Array;
}

/**
 * The AEAD key and nonce for one message.
 *
 * Derived together so the nonce cannot be chosen independently of the key: the
 * only way to repeat a nonce is to repeat a message key, which the chain does
 * not do.
 */
export function messageAead(messageKey: Uint8Array): AeadMaterial {
  if (!(messageKey instanceof Uint8Array) || messageKey.length !== MESSAGE_KEY_BYTES) {
    throw new Error(`ratchetChain: message key must be ${MESSAGE_KEY_BYTES} bytes`);
  }
  const material = hkdfSha256(
    messageKey,
    undefined,
    enc.encode(AEAD_LABEL),
    AEAD_KEY_BYTES + AEAD_NONCE_BYTES,
  );
  return {
    key: material.slice(0, AEAD_KEY_BYTES),
    nonce: material.slice(AEAD_KEY_BYTES),
  };
}

/**
 * Walk a chain forward `count` steps, returning every message key passed and
 * the chain key left at the end.
 *
 * This is what a receiver does when a message arrives out of order: the keys
 * for the messages it skipped have to be derived and kept (bounded and aged) or those messages can never be read. The bound itself belongs to the
 * session — this function refuses an absurd count so a header claiming
 * `N = 2³²` cannot be turned into work here, but the real policy limit
 * (`MAX_SKIP_JUMP`) is checked before this is called.
 */
export function advanceChain(
  chainKey: Uint8Array,
  count: number,
): { chainKey: Uint8Array; skippedMessageKeys: Uint8Array[] } {
  requireChainKey("chain key", chainKey);
  if (!Number.isInteger(count) || count < 0) {
    throw new Error(`ratchetChain: step count must be a non-negative integer, got ${count}`);
  }
  if (count > 100_000) {
    // A hard ceiling far above MAX_SKIP_JUMP: reaching it means the caller
    // skipped its own bound check, and the answer is to fail loudly rather
    // than to spend a minute deriving keys nobody asked for.
    throw new Error(`ratchetChain: refusing to advance ${count} steps`);
  }

  const skippedMessageKeys: Uint8Array[] = [];
  let current = chainKey;
  for (let i = 0; i < count; i++) {
    const step = stepChain(current);
    skippedMessageKeys.push(step.messageKey);
    current = step.nextChainKey;
  }
  return { chainKey: current, skippedMessageKeys };
}
