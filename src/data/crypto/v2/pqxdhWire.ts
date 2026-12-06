/**
 * The wire form of a PQXDH handshake header — one definition for both
 * directions.
 *
 * Same discipline as `rosterWire` and `groupStateWire`: writer and reader live
 * in one file, because a field the reader drops is a field the derivation
 * still covers, and the failure then surfaces as "the session root does not
 * match" with nothing pointing at the missing field.
 *
 * THIS HEADER IS NOT PUBLIC. The protocol is explicit that it travels INSIDE the
 * sealed bootstrap envelope, never in a transport-visible field: `IK_i` in
 * cleartext deanonymizes the first-contact event. This module
 * produces the bytes; sealing them is the envelope's job, and nothing here may
 * be handed to a transport that is not already sealing.
 *
 * WHY BYTES RATHER THAN JSON, unlike its two siblings. A roster and a group
 * link are stored opaquely by the gateway and re-read later, so JSON buys
 * inspectability at no cost. This header is a fixed set of fixed-size keys and
 * ciphertexts that goes straight into a sealed envelope, where base64 inside
 * JSON would inflate 2.2 KB of ciphertext by a third for nobody to read. The
 * framing is the same as everywhere else in v2 — a `uint32` length before each
 * field (`canonicalBytes`) — so the layout is self-describing and a truncated
 * envelope cannot be read as a shorter, valid header.
 *
 * PARSING IS STRICT: every field is required, every length is checked against
 * what its algorithm defines, and a trailing byte is an error rather than
 * something to ignore. A header that cannot be parsed exactly is one a
 * handshake must not be attempted from.
 */

import {
  requireSessionSuite,
  requireSessionSuites,
  sessionSuiteByte,
  SuiteMismatchError,
} from "./cipherSuite";
import {
  handshakeBindsSuites,
  MLKEM_CIPHERTEXT_BYTES,
  X25519_BYTES,
  type HandshakeOffer,
} from "./pqxdh";

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

/**
 * Version byte. A handshake header is the one structure that cannot negotiate
 * its own format — it IS the negotiation — so the version is the first byte
 * and an unknown one is refused rather than guessed at. Version 2: the cipher suite is the second byte, and the transcript binds it.
 *
 * 3 is version 2 with the initiator's
 * accepted session suites, a `u16` (big-endian, unframed), right after the flags.
 * The version follows the suite: 2 is suite 1's header and 3 a session suite's
 * (suite 2's, `handshakeBindsSuites`); a version naming the other's suite is a
 * crossed pair, refused as `SuiteMismatchError`, never read as either.
 */
const WIRE_VERSION_SUITE_1 = 2;
/**
 * A handshake header that is not one well-formed header of a version this build
 * reads (`parseHandshakeOffer`): by name, so a reader catches it and nothing
 * else.
 */
export class HandshakeHeaderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HandshakeHeaderError";
  }
}

const WIRE_VERSION_SESSION_SUITE = 3;

function versionFor(suite: number): number {
  return handshakeBindsSuites(suite) ? WIRE_VERSION_SESSION_SUITE : WIRE_VERSION_SUITE_1;
}

/**
 * The suite byte read against the version byte: a known version, a session suite
 * this build reads, and the pair not crossed.
 */
function suiteOfVersion(version: number, suiteValue: number): number {
  if (version !== WIRE_VERSION_SUITE_1 && version !== WIRE_VERSION_SESSION_SUITE) {
    throw new HandshakeHeaderError(`parseHandshakeOffer: unsupported wire version ${version}`);
  }
  // A suite this build does not know is a fact about the reader, and it travels
  // as itself (`UnsupportedSuiteError`).
  const suite = requireSessionSuite(suiteValue, "handshake header");
  if (versionFor(suite) !== version) {
    throw new SuiteMismatchError(
      `handshake header version ${version}`,
      suite,
      version === WIRE_VERSION_SUITE_1 ? 1 : 2,
    );
  }
  return suite;
}

/**
 * Which optional fields the header carries. The one-time prekey's id and
 * ciphertext travel together: the id names the pool entry the responder must
 * consume, and without the ciphertext there is nothing to consume it for.
 */
const FLAG_HAS_ONE_TIME_PREKEY = 0b01;

function u32be(n: number): Uint8Array {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) {
    throw new Error(`pqxdhWire: length ${n} out of range`);
  }
  return new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
}

function field(value: Uint8Array): Uint8Array[] {
  return [u32be(value.length), value];
}

function concat(parts: ReadonlyArray<Uint8Array>): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/** Serialize the handshake header. The result goes inside the sealed envelope. */
export function encodeHandshakeOffer(offer: HandshakeOffer): Uint8Array {
  const hasOpk = Boolean(offer.oneTimePrekeyCiphertext);
  if (hasOpk !== Boolean(offer.opkId)) {
    throw new Error("pqxdhWire: a one-time prekey id and ciphertext must travel together");
  }

  const suite = sessionSuiteByte(offer.suite);
  const version = versionFor(suite);
  const parts: Uint8Array[] = [
    new Uint8Array([version, suite, hasOpk ? FLAG_HAS_ONE_TIME_PREKEY : 0]),
  ];
  if (version === WIRE_VERSION_SESSION_SUITE) {
    const set = requireSessionSuites(offer.initiatorSuites, "the initiator's session suites");
    parts.push(new Uint8Array([(set >>> 8) & 0xff, set & 0xff]));
  } else if (offer.initiatorSuites !== undefined) {
    throw new Error(`pqxdhWire: a suite-${suite} header carries no session suites`);
  }
  parts.push(
    ...field(offer.initiatorIdentityPub),
    ...field(offer.ephemeralPub),
    ...field(enc.encode(offer.spkId)),
    ...field(offer.signedPrekeyCiphertext),
  );
  if (hasOpk) {
    parts.push(...field(enc.encode(offer.opkId as string)));
    parts.push(...field(offer.oneTimePrekeyCiphertext as Uint8Array));
  }
  return concat(parts);
}

class Reader {
  private offset = 0;

  constructor(private readonly bytes: Uint8Array) {}

  byte(what: string): number {
    if (this.offset >= this.bytes.length) {
      throw new HandshakeHeaderError(`parseHandshakeOffer: truncated before ${what}`);
    }
    return this.bytes[this.offset++];
  }

  field(what: string, expected?: number): Uint8Array {
    if (this.offset + 4 > this.bytes.length) {
      throw new HandshakeHeaderError(`parseHandshakeOffer: truncated before ${what} length`);
    }
    const length =
      (this.bytes[this.offset] << 24) |
      (this.bytes[this.offset + 1] << 16) |
      (this.bytes[this.offset + 2] << 8) |
      this.bytes[this.offset + 3];
    this.offset += 4;
    if (length < 0 || this.offset + length > this.bytes.length) {
      throw new HandshakeHeaderError(
        `parseHandshakeOffer: ${what} claims ${length} bytes, past the end`,
      );
    }
    if (expected !== undefined && length !== expected) {
      throw new HandshakeHeaderError(
        `parseHandshakeOffer: ${what} must be ${expected} bytes, got ${length}`,
      );
    }
    const value = this.bytes.slice(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }

  text(what: string): string {
    const raw = this.field(what);
    if (raw.length === 0)
      throw new HandshakeHeaderError(`parseHandshakeOffer: ${what} must not be empty`);
    try {
      return dec.decode(raw);
    } catch {
      throw new HandshakeHeaderError(`parseHandshakeOffer: ${what} is not valid UTF-8`);
    }
  }

  end(): void {
    if (this.offset !== this.bytes.length) {
      throw new HandshakeHeaderError(
        `parseHandshakeOffer: ${this.bytes.length - this.offset} trailing byte(s) after the header`,
      );
    }
  }
}

/**
 * The suite a serialized header declares, without parsing the rest: what a
 * sender re-sealing a header it already holds (`pendingHandshake`) derives the
 * seal's key under. The header is the one place the handshake's suite is
 * written, so there is no second copy to disagree with it.
 */
export function handshakeSuiteOf(headerBytes: Uint8Array): number {
  if (headerBytes.length < 2) {
    throw new Error("pqxdhWire: not a handshake header of this version");
  }
  return suiteOfVersion(headerBytes[0], headerBytes[1]);
}

/**
 * Rebuild the header from the bytes the sealed envelope carried.
 *
 * Throws on anything it cannot read exactly — an unknown version, a length
 * that is not what the algorithm defines, a truncation, or a trailing byte.
 * The caller is about to derive a session root from these fields; there is no
 * partially-correct header worth proceeding with.
 */
export function parseHandshakeOffer(bytes: Uint8Array): HandshakeOffer {
  if (!(bytes instanceof Uint8Array)) {
    throw new HandshakeHeaderError("parseHandshakeOffer: expected bytes");
  }
  const reader = new Reader(bytes);

  const version = reader.byte("version");
  // Before anything else is read: a suite this build does not know is a fact
  // about the reader, and it travels as itself (`UnsupportedSuiteError`).
  const suite = suiteOfVersion(version, reader.byte("suite"));
  const flags = reader.byte("flags");
  if ((flags & ~FLAG_HAS_ONE_TIME_PREKEY) !== 0) {
    // An unknown flag means the writer put something here this reader does not
    // account for. Ignoring it would derive from a header read differently by
    // the two sides, which is the failure this whole module exists to prevent.
    throw new HandshakeHeaderError(
      `parseHandshakeOffer: unknown flag bits 0x${flags.toString(16)}`,
    );
  }

  // Version 3: the initiator's accepted set, refused by name when it names no
  // suite or one this build does not know (as a prekey's advertisement is).
  const initiatorSuites =
    version === WIRE_VERSION_SESSION_SUITE
      ? requireSessionSuites(
          (reader.byte("session suites") << 8) | reader.byte("session suites"),
          "handshake header's session suites",
        )
      : undefined;

  const offer: HandshakeOffer = {
    suite,
    ...(initiatorSuites !== undefined ? { initiatorSuites } : {}),
    initiatorIdentityPub: reader.field("IK_i", X25519_BYTES),
    ephemeralPub: reader.field("EK", X25519_BYTES),
    spkId: reader.text("spk_id"),
    signedPrekeyCiphertext: reader.field("CT_spk", MLKEM_CIPHERTEXT_BYTES),
  };

  if ((flags & FLAG_HAS_ONE_TIME_PREKEY) !== 0) {
    offer.opkId = reader.text("opk_id");
    offer.oneTimePrekeyCiphertext = reader.field("CT_opk", MLKEM_CIPHERTEXT_BYTES);
  }

  reader.end();
  return offer;
}
