/**
 * Header Encryption: the ratchet header, and nothing the network can read.
 *
 * WHAT THIS CLOSES
 *
 * The draft left the ratchet header authenticated but in the clear. Both
 * adversarial reviews rejected that, and the reason is worth keeping in front
 * of whoever edits this file: a delivery node that sees a stable per-device
 * pseudonym and exact per-direction counters on EVERY message can link all of
 * a device's traffic, across recipients and across epochs, without breaking a
 * single key. Sealed sender at layer 1 would be undone by layer 2.
 *
 * So the header — the header version, the cipher suite, the ratchet public
 * keys, the KEM ciphertext, `PN`, `N` and the sending `device_id` — is
 * encrypted under a header key that rotates with the chain it belongs to. The network sees an opaque blob and a bucketed length, and no field
 * derivable from a device id or an identity key. The header carries no content
 * type: that is bound in the body the message key seals (`boundPlaintext.ts`'s
 * purpose label, `messageBody.ts`'s `meta.content_type`).
 *
 * WHY THE HEADER IS ITS OWN AEAD, not part of the message body. The receiver
 * must read the header to know WHICH chain and which counter the body belongs
 * to — it cannot derive the body's key first. Header and body are therefore
 * encrypted separately, under keys from the same turn: the header under the
 * chain's header key, the body under a per-message key.
 *
 * TRY-BOTH-KEYS IS THE TURN DETECTOR. A receiver holds the header key of the
 * chain it is on and the one it expects next. A header that opens under the
 * current key is an ordinary message; one that opens under the next key
 * announces a turn. That is how Header Encryption replaces the cleartext
 * ratchet key as the signal, and it is why `openHeader` takes a list.
 */

import { requireSessionSuite, SuiteMismatchError, suiteByte } from "./cipherSuite";
import { PQ_CHUNK_BYTES, PQ_KIND, type PqBlock, type PqKind } from "./pqBraid";
import { MLKEM_CIPHERTEXT_BYTES, MLKEM_PUBLIC_BYTES, X25519_BYTES } from "./pqxdh";
import { HEADER_KEY_BYTES } from "./ratchetRoot";
import { hkdfSha256, randomBytes, secretboxOpenOrNull, secretboxSeal } from "@/data/crypto/core";

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

/**
 * 2: the cipher suite is the byte
 * after the version, and the header is ONE size — the sender's device id is
 * followed by zeros up to `SENDER_ID_SLOT_BYTES`, so a header does not tell a
 * long device id from a short one.
 *
 * The suite inside the box is a declaration the session compares with its own;
 * the BINDING is the key: the header key comes from the session root, and the
 * root from a transcript and an HKDF that carry the suite (`pqxdh.ts`), so a
 * header of another suite does not open at all.
 */
const WIRE_VERSION = 2;
const NONCE_BYTES = 24;
/** Room for a device id (`DEVICE_ID`: 1–64 of `[A-Za-z0-9-]`) and the pad that fills it. */
const SENDER_ID_SLOT_BYTES = 64;
/** Counters are u32: 4 billion messages in one chain is not a real session. */
const MAX_COUNTER = 0xffffffff;

export interface RatchetHeader {
  /** The suite of the session the header belongs to. */
  suite: number;
  /** The sender's current ratchet public key for this chain. */
  ratchetPublic: Uint8Array;
  /** The sender's current ML-KEM ratchet public key. */
  mlkemRatchetPublic: Uint8Array;
  /** The encapsulation against the receiver's ML-KEM ratchet key. */
  kemCiphertext: Uint8Array;
  /** How many messages the sender's PREVIOUS chain contained (`PN`). */
  previousChainLength: number;
  /** This message's index in the current chain (`N`). */
  messageNumber: number;
  /** Which of the sender's devices this is — off the wire. */
  senderDeviceId: string;
}

function u32be(n: number, what: string): Uint8Array {
  if (!Number.isInteger(n) || n < 0 || n > MAX_COUNTER) {
    throw new Error(`ratchetHeader: ${what} must be a u32, got ${n}`);
  }
  return new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
}

function field(value: Uint8Array): Uint8Array[] {
  return [u32be(value.length, "field length"), value];
}

function concat(parts: ReadonlyArray<Uint8Array>): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function requireBytes(name: string, value: Uint8Array, expected: number): Uint8Array {
  if (!(value instanceof Uint8Array) || value.length !== expected) {
    throw new Error(
      `ratchetHeader: ${name} must be ${expected} bytes, got ${
        value instanceof Uint8Array ? value.length : typeof value
      }`,
    );
  }
  return value;
}

const HEADER_KEY_INIT_LABELS = {
  /** Header key for the chain the handshake INITIATOR sends on first. */
  initiator: "anchat-hk-init-i2r-v2",
  /** Header key for the chain the RESPONDER sends on first. */
  responder: "anchat-hk-init-r2i-v2",
} as const;

/**
 * The two header keys a fresh session starts with, derived from `RK₀`.
 *
 * Header Encryption needs a key for the FIRST turn's header, which by
 * definition no turn has produced yet. Both sides hold `RK₀` after PQXDH, so
 * both can derive this pair — one per direction, separately labelled so the
 * two directions never share a header key.
 */
export function initialHeaderKeys(rootKey: Uint8Array): {
  initiatorToResponder: Uint8Array;
  responderToInitiator: Uint8Array;
} {
  requireBytes("root key", rootKey, 32);
  return {
    initiatorToResponder: hkdfSha256(
      rootKey,
      undefined,
      enc.encode(HEADER_KEY_INIT_LABELS.initiator),
      HEADER_KEY_BYTES,
    ),
    responderToInitiator: hkdfSha256(
      rootKey,
      undefined,
      enc.encode(HEADER_KEY_INIT_LABELS.responder),
      HEADER_KEY_BYTES,
    ),
  };
}

/**
 * The plaintext layout, before it is sealed. EVERY header is the same length
 * (`HEADER_PLAINTEXT_BYTES`): the ratchet key, the ML-KEM key and the KEM
 * ciphertext ride in all of them, not only in the one that announces a turn, so
 * a turn is not larger than any other message's header — and the device id's
 * slot is filled to its maximum, so its length is not a tell either.
 */
function encodeHeader(header: RatchetHeader): Uint8Array {
  const id = enc.encode(header.senderDeviceId);
  if (id.length > SENDER_ID_SLOT_BYTES) {
    throw new Error(
      `ratchetHeader: sender device id is ${id.length} bytes, the slot is ${SENDER_ID_SLOT_BYTES}`,
    );
  }
  return concat([
    new Uint8Array([WIRE_VERSION, suiteByte(header.suite)]),
    ...field(requireBytes("ratchet key", header.ratchetPublic, X25519_BYTES)),
    ...field(requireBytes("mlkem ratchet key", header.mlkemRatchetPublic, MLKEM_PUBLIC_BYTES)),
    ...field(requireBytes("kem ciphertext", header.kemCiphertext, MLKEM_CIPHERTEXT_BYTES)),
    u32be(header.previousChainLength, "previous chain length"),
    u32be(header.messageNumber, "message number"),
    ...field(id),
    ...field(new Uint8Array(SENDER_ID_SLOT_BYTES - id.length)),
  ]);
}

/** Version, suite, three keys, two counters, and the id slot (id and pad together). */
export const HEADER_PLAINTEXT_BYTES =
  2 +
  (4 + X25519_BYTES) +
  (4 + MLKEM_PUBLIC_BYTES) +
  (4 + MLKEM_CIPHERTEXT_BYTES) +
  8 +
  (4 + 4 + SENDER_ID_SLOT_BYTES);

/** What `sealHeader` returns, always: nonce, the box, and its tag. */
export const SEALED_HEADER_BYTES = NONCE_BYTES + HEADER_PLAINTEXT_BYTES + 16;

/**
 * Seal a header under the chain's header key.
 *
 * The nonce is random rather than derived: unlike a message key, one
 * header key covers every message in a chain, so there is no per-message
 * secret to derive a nonce from. 192 bits of randomness per header is the
 * standard answer to that, and a collision needs ~2^96 headers in one chain.
 */
export function sealHeader(header: RatchetHeader, headerKey: Uint8Array): Uint8Array {
  requireBytes("header key", headerKey, HEADER_KEY_BYTES);
  if (header.senderDeviceId === "") {
    throw new Error("ratchetHeader: sender device id must not be empty");
  }
  const nonce = randomBytes(NONCE_BYTES);
  return concat([nonce, secretboxSeal(headerKey, nonce, encodeHeader(header))]);
}

class Reader {
  private offset = 0;
  constructor(private readonly bytes: Uint8Array) {}

  byte(what: string): number {
    if (this.offset >= this.bytes.length)
      throw new HeaderMalformedError(false, `ratchetHeader: truncated at ${what}`);
    return this.bytes[this.offset++];
  }

  u32(what: string): number {
    if (this.offset + 4 > this.bytes.length) {
      throw new HeaderMalformedError(false, `ratchetHeader: truncated before ${what}`);
    }
    const value =
      this.bytes[this.offset] * 0x1000000 +
      ((this.bytes[this.offset + 1] << 16) |
        (this.bytes[this.offset + 2] << 8) |
        this.bytes[this.offset + 3]);
    this.offset += 4;
    return value;
  }

  field(what: string, expected?: number): Uint8Array {
    const length = this.u32(`${what} length`);
    if (this.offset + length > this.bytes.length) {
      throw new HeaderMalformedError(
        false,
        `ratchetHeader: ${what} claims ${length} bytes, past the end`,
      );
    }
    if (expected !== undefined && length !== expected) {
      throw new HeaderMalformedError(
        false,
        `ratchetHeader: ${what} must be ${expected} bytes, got ${length}`,
      );
    }
    const value = this.bytes.slice(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }

  end(): void {
    if (this.offset !== this.bytes.length) {
      throw new HeaderMalformedError(
        false,
        `ratchetHeader: ${this.bytes.length - this.offset} trailing byte(s)`,
      );
    }
  }
}

/**
 * A header that opened under a session's header key and that the parser refuses: the session answers it by name, never by a
 * throw. The box authenticates the PEER, not the layout — any contact holding a
 * session can seal bytes that do not parse — and a throw is the deposit pipeline's
 * signal for a fault of this device (roll back, try again), so one such deposit
 * stopped the mailbox at every pull. `block` says the refusal is of suite 2's PQ
 * block (`pq-block-malformed`); a version-2 header has none, so it is always
 * `false` there. One declaration for both suites' parsers.
 */
export class HeaderMalformedError extends Error {
  readonly block: boolean;
  constructor(block: boolean, message: string) {
    super(message);
    this.name = "HeaderMalformedError";
    this.block = block;
  }
}

/**
 * The version byte and the suite byte, held to one pair: version 2 is suite
 * 1's header and version 3 suite 2's. A session's suite selects the parser; a header
 * of the other suite, or a pair crossed inside the box, is `SuiteMismatchError` —
 * the session answers it `suite-mismatch`, never "unknown" (this build reads both).
 * A version this module does not read, and a suite byte of zero (no suite at all: a
 * layout fault, not the registry's suite question), are `HeaderMalformedError`; a
 * suite the registry does not know is `UnsupportedSuiteError`.
 */
function versionAndSuite(reader: Reader, expectedVersion: number, expectedSuite: number): number {
  const version = reader.byte("version");
  if (version === WIRE_VERSION || version === WIRE_VERSION_S2) {
    if (version !== expectedVersion) {
      throw new SuiteMismatchError(
        "ratchet header",
        version === WIRE_VERSION ? 1 : 2,
        expectedSuite,
      );
    }
  } else {
    throw new HeaderMalformedError(false, `ratchetHeader: unsupported header version ${version}`);
  }
  const byte = reader.byte("suite");
  if (byte === 0) throw new HeaderMalformedError(false, "ratchetHeader: the suite byte is zero");
  const suite = requireSessionSuite(byte, "ratchet header");
  if (suite !== expectedSuite) {
    throw new SuiteMismatchError(`ratchet header version ${version}`, suite, expectedSuite);
  }
  return suite;
}

/**
 * A version-2 plaintext, read strictly. A suite the registry knows and a session
 * does not run is `SuiteMismatchError`, and one it does not know
 * `UnsupportedSuiteError`, as the registry names them; every other refusal — a
 * version this module does not read, a short or long field, trailing bytes, a pad
 * that is not zero, a device id that is not UTF-8 or is empty, a suite byte of
 * zero — is `HeaderMalformedError`, thrown where it is found. Nothing else is
 * caught and renamed: a throw of any other class is a fault of this
 * device, and it goes up as one instead of being settled as the peer's refusal.
 * MUTATION: a refusal thrown as a plain `Error` — a contact's one malformed header
 *   stops this device's mailbox page at every pull.
 */
function decodeHeader(plain: Uint8Array): RatchetHeader {
  const reader = new Reader(plain);
  const header: RatchetHeader = {
    suite: versionAndSuite(reader, WIRE_VERSION, 1),
    ratchetPublic: reader.field("ratchet key", X25519_BYTES),
    mlkemRatchetPublic: reader.field("mlkem ratchet key", MLKEM_PUBLIC_BYTES),
    kemCiphertext: reader.field("kem ciphertext", MLKEM_CIPHERTEXT_BYTES),
    previousChainLength: reader.u32("previous chain length"),
    messageNumber: reader.u32("message number"),
    senderDeviceId: "",
  };
  const deviceId = reader.field("sender device id");
  // The pad is canonical: exactly the zeros that fill the slot. Anything else
  // would be a second encoding of the same header.
  const pad = reader.field("pad", SENDER_ID_SLOT_BYTES - deviceId.length);
  if (pad.some(b => b !== 0))
    throw new HeaderMalformedError(false, "ratchetHeader: the pad is not zero");
  reader.end();

  try {
    header.senderDeviceId = dec.decode(deviceId);
  } catch {
    throw new HeaderMalformedError(false, "ratchetHeader: sender device id is not valid UTF-8");
  }
  if (header.senderDeviceId === "") {
    throw new HeaderMalformedError(false, "ratchetHeader: sender device id must not be empty");
  }
  return header;
}

interface OpenedRatchetHeader {
  header: RatchetHeader;
  /** Which of the offered keys opened it — the index the caller passed. */
  keyIndex: number;
}

/**
 * Open a header with the keys this session currently holds.
 *
 * `headerKeys` is ordered by the caller — current chain first, then the chain
 * it expects next — and the INDEX that worked is returned rather than a
 * boolean, because "which key opened it" is the turn signal (see the header).
 *
 * Throws `HeaderMalformedError`, `SuiteMismatchError` or `UnsupportedSuiteError`
 * when a key opens it and its plaintext does not parse (`decodeHeader`); any other
 * throw is a fault of the caller's keys.
 *
 * Returns null when no key opens it. That is not always an attack: a message
 * from a chain this device has already moved past, or one addressed to another
 * session, looks exactly the same from here. The caller decides; this function
 * does not guess.
 */
export function openHeader(
  sealed: Uint8Array,
  headerKeys: ReadonlyArray<Uint8Array>,
): OpenedRatchetHeader | null {
  if (!(sealed instanceof Uint8Array) || sealed.length <= NONCE_BYTES) {
    return null;
  }
  const nonce = sealed.slice(0, NONCE_BYTES);
  const ciphertext = sealed.slice(NONCE_BYTES);

  for (let i = 0; i < headerKeys.length; i++) {
    requireBytes(`header key[${i}]`, headerKeys[i], HEADER_KEY_BYTES);
    const plain = secretboxOpenOrNull(headerKeys[i], nonce, ciphertext);
    if (!plain) continue;
    // Authenticated as the peer's, not as well formed: a layout that does not
    // parse throws `HeaderMalformedError` (or the registry's suite error) and is
    // never guessed at; the session turns it into a refusal by name.
    return { header: decodeHeader(plain), keyIndex: i };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Suite 2's header, version 3.

/** Version 3: suite 2's one header, the same size whatever it carries. */
const WIRE_VERSION_S2 = 3;
const SUITE_2 = 2;

export interface RatchetHeaderS2 {
  suite: 2;
  /** The sender's current X25519 ratchet key for this chain (suite 2 has no ML-KEM ratchet key). */
  ratchetPublic: Uint8Array;
  /** `PN`. */
  previousChainLength: number;
  /** `N`. */
  messageNumber: number;
  /** The epoch this chain's turn mixed into the root, 0 for none: in every header of the chain. */
  mixEpoch: number;
  /** The one PQ block every suite-2 header carries. */
  pq: PqBlock;
  senderDeviceId: string;
}

function u16be(n: number, what: string): Uint8Array {
  if (!Number.isInteger(n) || n < 0 || n > 0xffff) {
    throw new Error(`ratchetHeader: ${what} must be a u16, got ${n}`);
  }
  return new Uint8Array([(n >>> 8) & 0xff, n & 0xff]);
}

/**
 * The plaintext of a version-3 header: version, suite, the ratchet key, `PN`,
 * `N`, `mix_epoch`, `pq_epoch`, `pq_kind`, a reserved zero, `pq_index`, the 192-byte
 * chunk, and the sender's device id in its padded slot. 326 bytes, always.
 */
export function headerPlaintextS2(header: RatchetHeaderS2): Uint8Array {
  if (header.suite !== SUITE_2) throw new Error("ratchetHeader: a version-3 header is suite 2's");
  const id = enc.encode(header.senderDeviceId);
  if (id.length > SENDER_ID_SLOT_BYTES) {
    throw new Error(
      `ratchetHeader: sender device id is ${id.length} bytes, the slot is ${SENDER_ID_SLOT_BYTES}`,
    );
  }
  const pq = header.pq;
  requireBytes("pq chunk", pq.chunk, PQ_CHUNK_BYTES);
  if (pq.kind === PQ_KIND.NONE && (pq.index !== 0 || pq.chunk.some(b => b !== 0))) {
    throw new Error("ratchetHeader: a `none` block carries index 0 and a zero chunk");
  }
  if (![PQ_KIND.NONE, PQ_KIND.KEY, PQ_KIND.C1, PQ_KIND.C2].includes(pq.kind)) {
    throw new Error(`ratchetHeader: pq_kind ${String(pq.kind)}`);
  }
  return concat([
    new Uint8Array([WIRE_VERSION_S2, SUITE_2]),
    ...field(requireBytes("ratchet key", header.ratchetPublic, X25519_BYTES)),
    u32be(header.previousChainLength, "previous chain length"),
    u32be(header.messageNumber, "message number"),
    u32be(header.mixEpoch, "mix_epoch"),
    u32be(pq.epoch, "pq_epoch"),
    new Uint8Array([pq.kind, 0]),
    u16be(pq.index, "pq_index"),
    ...field(pq.chunk),
    ...field(id),
    ...field(new Uint8Array(SENDER_ID_SLOT_BYTES - id.length)),
  ]);
}

/** Suite 2's header plaintext: 326 bytes. */
export const HEADER_PLAINTEXT_BYTES_S2 =
  2 +
  (4 + X25519_BYTES) +
  8 +
  4 +
  4 +
  1 +
  1 +
  2 +
  (4 + PQ_CHUNK_BYTES) +
  (4 + 4 + SENDER_ID_SLOT_BYTES);

/** Suite 2's sealed header: 366 bytes, `WIRE_SEALED_HEADER_BYTES[2]`. */
export const SEALED_HEADER_BYTES_S2 = NONCE_BYTES + HEADER_PLAINTEXT_BYTES_S2 + 16;

/** Seal a version-3 header under the chain's header key (random nonce, as version 2). */
export function sealHeaderS2(header: RatchetHeaderS2, headerKey: Uint8Array): Uint8Array {
  requireBytes("header key", headerKey, HEADER_KEY_BYTES);
  if (header.senderDeviceId === "") {
    throw new Error("ratchetHeader: sender device id must not be empty");
  }
  const nonce = randomBytes(NONCE_BYTES);
  return concat([nonce, secretboxSeal(headerKey, nonce, headerPlaintextS2(header))]);
}

/**
 * A version-3 plaintext, strictly (V5): the version and the suite held to one pair,
 * the reserved byte zero, a known kind, `none` with index 0 and a zero chunk, a chunk
 * of exactly 192 bytes, the id pad zero, nothing after it. A crossed version and suite
 * is `SuiteMismatchError` and an unknown suite `UnsupportedSuiteError`, as the registry
 * names them; every other refusal is `HeaderMalformedError`, thrown where it is found.
 * Nothing else is caught and renamed (as `decodeHeader`): a throw of any other class is a fault
 * of this device and goes up as one.
 * MUTATION: a refusal thrown as a plain `Error` — refused as this device's fault, the
 *   peer's malformed header stops the mailbox page at every pull.
 */
export function decodeHeaderS2(plain: Uint8Array): RatchetHeaderS2 {
  const block = (message: string): never => {
    throw new HeaderMalformedError(true, message);
  };
  const reader = new Reader(plain);
  versionAndSuite(reader, WIRE_VERSION_S2, SUITE_2);
  const ratchetPublic = reader.field("ratchet key", X25519_BYTES);
  const previousChainLength = reader.u32("previous chain length");
  const messageNumber = reader.u32("message number");
  const mixEpoch = reader.u32("mix_epoch");
  const pqEpoch = reader.u32("pq_epoch");
  const kind = reader.byte("pq_kind");
  if (kind > PQ_KIND.C2) block(`ratchetHeader: pq_kind ${kind}`);
  if (reader.byte("reserved") !== 0) block("ratchetHeader: the reserved byte is not zero");
  const index = reader.byte("pq_index") * 256 + reader.byte("pq_index");
  let chunk: Uint8Array;
  try {
    chunk = reader.field("pq chunk", PQ_CHUNK_BYTES);
  } catch (err) {
    // The chunk's own layout fault is the block's (`pq-block-malformed`); only that is renamed.
    if (!(err instanceof HeaderMalformedError)) throw err;
    return block(err.message);
  }
  if (kind === PQ_KIND.NONE && (index !== 0 || chunk.some(b => b !== 0))) {
    block("ratchetHeader: a `none` block carries index 0 and a zero chunk");
  }
  const deviceId = reader.field("sender device id");
  if (deviceId.length > SENDER_ID_SLOT_BYTES) {
    throw new HeaderMalformedError(
      false,
      "ratchetHeader: sender device id is longer than its slot",
    );
  }
  const pad = reader.field("pad", SENDER_ID_SLOT_BYTES - deviceId.length);
  if (pad.some(b => b !== 0)) {
    throw new HeaderMalformedError(false, "ratchetHeader: the pad is not zero");
  }
  reader.end();
  let senderDeviceId: string;
  try {
    senderDeviceId = dec.decode(deviceId);
  } catch {
    throw new HeaderMalformedError(false, "ratchetHeader: sender device id is not valid UTF-8");
  }
  if (senderDeviceId === "") {
    throw new HeaderMalformedError(false, "ratchetHeader: sender device id must not be empty");
  }
  return {
    suite: SUITE_2,
    ratchetPublic,
    previousChainLength,
    messageNumber,
    mixEpoch,
    pq: { epoch: pqEpoch, kind: kind as PqKind, index, chunk },
    senderDeviceId,
  };
}

/**
 * The box alone: which of the keys opens a sealed header, and its plaintext, without
 * parsing it. Never throws for any `sealed` (the keys are the session's).
 */
export function openHeaderBoxS2(
  sealed: unknown,
  headerKeys: ReadonlyArray<Uint8Array>,
): { plaintext: Uint8Array; keyIndex: number } | null {
  if (!(sealed instanceof Uint8Array) || sealed.length <= NONCE_BYTES) return null;
  const nonce = sealed.slice(0, NONCE_BYTES);
  const ciphertext = sealed.slice(NONCE_BYTES);
  for (let i = 0; i < headerKeys.length; i++) {
    requireBytes(`header key[${i}]`, headerKeys[i], HEADER_KEY_BYTES);
    const plaintext = secretboxOpenOrNull(headerKeys[i], nonce, ciphertext);
    if (plaintext) return { plaintext, keyIndex: i };
  }
  return null;
}

/**
 * `openHeader` for a suite-2 session: the keys in the caller's order, the index that
 * opened, and the plaintext (the body's AEAD is salted with it). A box that opens
 * and does not parse throws the parser's named error (`HeaderMalformedError`,
 * `SuiteMismatchError`, `UnsupportedSuiteError`), which the session turns into a refusal.
 */
export function openHeaderS2(
  sealed: Uint8Array,
  headerKeys: ReadonlyArray<Uint8Array>,
): { header: RatchetHeaderS2; keyIndex: number; plaintext: Uint8Array } | null {
  const box = openHeaderBoxS2(sealed, headerKeys);
  if (!box) return null;
  return {
    header: decodeHeaderS2(box.plaintext),
    keyIndex: box.keyIndex,
    plaintext: box.plaintext,
  };
}
