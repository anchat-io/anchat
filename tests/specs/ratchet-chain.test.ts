/**
 * The symmetric ratchet chain.
 *
 * Forward secrecy at this layer is a property of arithmetic, not of intent: a
 * message key must not reveal the chain it came from, and the chain must never
 * hand out the same key twice. Both are asserted here, along with the AEAD derivation's real
 * point — that a nonce cannot be chosen apart from its key, so nonce reuse can
 * only happen if key reuse does.
 */
import { sha256 } from "@noble/hashes/sha256";

import {
  advanceChain,
  messageAead,
  stepChain,
  AEAD_NONCE_BYTES,
} from "@/data/crypto/v2/ratchetChain";
import { toHex } from "@/data/crypto/utils/encoding";

const ROOT = sha256(new Uint8Array([1, 2, 3]));

describe("symmetric chain", () => {
  it("produces a distinct message key and a moved chain key", () => {
    const step = stepChain(ROOT);
    expect(toHex(step.messageKey)).not.toBe(toHex(step.nextChainKey));
    expect(toHex(step.nextChainKey)).not.toBe(toHex(ROOT));
    expect(step.messageKey).toHaveLength(32);
  });

  it("never repeats a message key", () => {
    const seen = new Set<string>();
    let chainKey = ROOT;
    for (let i = 0; i < 200; i++) {
      const step = stepChain(chainKey);
      const hex = toHex(step.messageKey);
      expect(seen.has(hex)).toBe(false);
      seen.add(hex);
      chainKey = step.nextChainKey;
    }
  });

  it("does not let a message key stand in for the chain", () => {
    // The whole point of the two constants: holding one message key must not
    // let an attacker continue the chain.
    const step = stepChain(ROOT);
    const fromMessageKey = stepChain(step.messageKey);
    const honest = stepChain(step.nextChainKey);
    expect(toHex(fromMessageKey.messageKey)).not.toBe(toHex(honest.messageKey));
  });

  it("is deterministic, so both sides walk the same chain", () => {
    expect(toHex(stepChain(ROOT).messageKey)).toBe(toHex(stepChain(ROOT).messageKey));
  });

  it("pins the chain step", () => {
    // A vector, so a refactor of the KDF cannot silently change a chain that
    // two shipped versions must agree on.
    const step = stepChain(new Uint8Array(32).fill(0x0a));
    expect(toHex(step.messageKey)).toBe(
      "8f39ba53cc4c256791c114e80b5a44dde6f6fedb7b7b5dd8632da469798c41b0",
    );
    expect(toHex(step.nextChainKey)).toBe(
      "ad40e434449ee8d805faefd7c264a2e80e5b4d39683f54f4252127907be8ca07",
    );
  });

  it("refuses a chain key of the wrong size", () => {
    expect(() => stepChain(new Uint8Array(31))).toThrow(/chain key must be 32 bytes/);
  });
});

describe("message AEAD material", () => {
  it("derives key and nonce together from the message key", () => {
    const { messageKey } = stepChain(ROOT);
    const a = messageAead(messageKey);
    const b = messageAead(messageKey);

    expect(a.nonce).toHaveLength(AEAD_NONCE_BYTES);
    expect(toHex(a.key)).toBe(toHex(b.key));
    expect(toHex(a.nonce)).toBe(toHex(b.nonce));
    expect(toHex(a.key)).not.toBe(toHex(a.nonce.slice(0, 24)));
  });

  it("gives a different nonce for every message, because the key differs", () => {
    const nonces = new Set<string>();
    let chainKey = ROOT;
    for (let i = 0; i < 100; i++) {
      const step = stepChain(chainKey);
      nonces.add(toHex(messageAead(step.messageKey).nonce));
      chainKey = step.nextChainKey;
    }
    expect(nonces.size).toBe(100);
  });

  it("does not derive the AEAD key from the chain key by accident", () => {
    const step = stepChain(ROOT);
    expect(toHex(messageAead(step.messageKey).key)).not.toBe(toHex(step.messageKey));
  });
});

describe("skipping ahead (for skipped keys)", () => {
  it("returns every key it passed and lands where stepping would", () => {
    const { chainKey, skippedMessageKeys } = advanceChain(ROOT, 5);

    let manual = ROOT;
    const manualKeys: string[] = [];
    for (let i = 0; i < 5; i++) {
      const step = stepChain(manual);
      manualKeys.push(toHex(step.messageKey));
      manual = step.nextChainKey;
    }

    expect(skippedMessageKeys.map(toHex)).toEqual(manualKeys);
    expect(toHex(chainKey)).toBe(toHex(manual));
  });

  it("does nothing for zero steps", () => {
    const result = advanceChain(ROOT, 0);
    expect(result.skippedMessageKeys).toHaveLength(0);
    expect(toHex(result.chainKey)).toBe(toHex(ROOT));
  });

  it("refuses an absurd jump rather than deriving for a minute", () => {
    // MAX_SKIP_JUMP is the session's check; this is the backstop for a caller
    // that skipped it, so a header claiming 2^32 costs nothing.
    expect(() => advanceChain(ROOT, 4_294_967_295)).toThrow(/refusing to advance/);
    expect(() => advanceChain(ROOT, -1)).toThrow(/non-negative/);
  });
});
