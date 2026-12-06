/**
 * A suite-1 ratchet header that OPENS under a session's header key and does not
 * parse: the box authenticates the peer, the layout is the test's.
 *
 * `resealed` opens a real sealed header with the key it was sealed under, hands
 * its plaintext to `edit`, and seals the result under the same key and nonce —
 * exactly what a contact holding the session can send.
 */
import { secretboxOpenOrNull, secretboxSeal } from "@/data/crypto/core";

const NONCE_BYTES = 24;
/** version + suite + (4+32) ratchet key + (4+1184) ML-KEM key + (4+1088) KEM ct + PN + N. */
const DEVICE_ID_FIELD_AT = 2 + 36 + 1188 + 1092 + 8;
const SLOT = 64;

export function resealed(
  sealedHeader: Uint8Array,
  headerKey: Uint8Array,
  edit: (plain: Uint8Array) => Uint8Array,
): Uint8Array {
  const nonce = sealedHeader.slice(0, NONCE_BYTES);
  const plain = secretboxOpenOrNull(headerKey, nonce, sealedHeader.slice(NONCE_BYTES));
  if (!plain) throw new Error("malformedHeader: the key given does not open the header");
  const box = secretboxSeal(headerKey, nonce, edit(Uint8Array.from(plain)));
  const out = new Uint8Array(NONCE_BYTES + box.length);
  out.set(nonce);
  out.set(box, NONCE_BYTES);
  return out;
}

const u32 = (n: number) =>
  new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);

function withByte(plain: Uint8Array, at: number, value: number): Uint8Array {
  const out = Uint8Array.from(plain);
  out[at] = value;
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/**
 * Every layout of a version-2 header the parser refuses as malformed — each one an
 * edit of a valid plaintext. A suite this build does not know is `UNKNOWN_SUITE`
 * below, its own refusal (`suite-unsupported`).
 */
export const MALFORMED_LAYOUTS: ReadonlyArray<[string, (plain: Uint8Array) => Uint8Array]> = [
  // Not 3: version 3 is suite 2's header, a `suite-mismatch` under a suite-1 session.
  ["a header version this module does not read", p => withByte(p, 0, 9)],
  ["a suite byte of zero (no suite)", p => withByte(p, 1, 0)],
  ["truncated", p => p.slice(0, p.length - 1)],
  ["a trailing byte", p => concat(p, new Uint8Array([0]))],
  ["a pad that is not zero", p => withByte(p, p.length - 1, 1)],
  ["a device id that is not UTF-8", p => withByte(p, DEVICE_ID_FIELD_AT + 4, 0xff)],
  [
    "an empty device id",
    p => concat(p.slice(0, DEVICE_ID_FIELD_AT), u32(0), u32(SLOT), new Uint8Array(SLOT)),
  ],
];

/** The same header naming a suite no build has registered. */
export const UNKNOWN_SUITE = (p: Uint8Array) => withByte(p, 1, 0x7f);
