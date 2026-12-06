/**
 * What the iPhone's notification extension is shared (format:
 * modules/anchat-notify/FORMAT.md, "The peek share").
 *
 * Pure: it builds the two texts the native store writes. The ring's key material is
 * mapped to the extension's shape HERE and nowhere else (`ringKeyOf`): the Rust core's
 * `DeliveryRingKey` is `{ keyId, x25519Secret, mlkemSecret }`, and the device stores the
 * ML-KEM secret as its 64-byte FIPS 203 seed (`mlkemSeed`, `deliveryKey.ts`). If the core
 * takes the seed, the field is shared as it is stored; if it takes the expanded secret key,
 * this one function derives it. The Swift side maps the same field in one place too
 * (`CoreDepositPeek.swift`).
 */

import type { DeliveryKeyPair, DeliveryKeyRing } from "@/data/crypto/v2/deliveryKey";
import { toBase64 } from "@/data/crypto/utils/encoding";

/** The share's format version (`v`). The extension refuses another. */
export const PEEK_SHARE_VERSION = 1;

export interface PeekShareInput {
  mailboxId: string;
  /** The URL of the `mailbox-peek` function on the namespace's gateway. */
  peekUrl: string;
  /** The 32-byte Ed25519 seed of this device's peek key. */
  peekSeed: Uint8Array;
  ring: DeliveryKeyRing;
}

/** One key of the ring as the extension reads it. */
function ringKeyOf(pair: DeliveryKeyPair) {
  return {
    keyId: toBase64(pair.keyId),
    x25519Secret: toBase64(pair.x25519Secret),
    mlkemSeed: toBase64(pair.mlkemSeed),
  };
}

/**
 * `{ v, peekSeed, ring: [current, previous?] }`: the text of the keychain item.
 * Fixed key order, so equal content is equal text (the writer skips a write that
 * equals the last).
 */
export function peekSecretsJson(input: PeekShareInput): string {
  const ring = [input.ring.current, ...(input.ring.previous ? [input.ring.previous] : [])];
  return JSON.stringify({
    v: PEEK_SHARE_VERSION,
    peekSeed: toBase64(input.peekSeed),
    ring: ring.map(ringKeyOf),
  });
}

/** `{ v, mailboxId, peekUrl }`: the text of the App Group file. Nothing secret. */
export function peekPublicJson(input: PeekShareInput): string {
  return JSON.stringify({
    v: PEEK_SHARE_VERSION,
    mailboxId: input.mailboxId,
    peekUrl: input.peekUrl,
  });
}
