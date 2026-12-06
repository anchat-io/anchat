/**
 * The sealed handshake: what a message to a device that has not answered our
 * handshake carries in front of the ratchet message.
 *
 * WHAT THE SPEC SAYS, AND WHAT IT LEAVES OPEN
 *
 * The protocol requires the handshake header to travel "inside the sealed E2EE-
 * bootstrap envelope, not in any transport-visible field", because `IK_i` in
 * cleartext deanonymizes the first-contact event. It does not say what seals
 * that envelope — and it cannot be the session, because the header is what the
 * recipient needs in order to derive the session. The resolution
 * implemented here: the header and the SENDER'S SIGNED DEVICE CREDENTIAL are
 * sealed to the RECIPIENT DEVICE'S published credential keys (X25519 +
 * ML-KEM-768) with the hybrid KEM this codebase already uses. Those keys are
 * exactly what the recipient has before any session exists, and they are
 * already account-signed and roster-bound, so nothing new has to be trusted.
 *
 * THE SEAL CARRIES THE HANDSHAKE AND NOTHING ELSE. The ratchet
 * message travels beside it, as it is — the session the header establishes is
 * what reads it, and its own AEAD is what authenticates it before anything is
 * committed. It used to be sealed once more under a key from `RK₀`; that
 * made the first message the only one that could carry a handshake, since
 * `RK₀` is gone after the first turn — and a lost first message left every
 * later one unopenable. Now every message carries the seal until the responder
 * answers, and the first is no different from the rest.
 *
 * A FRESH OUTER KEY EVERY TIME. Two messages carrying the same handshake must
 * not be linkable on the wire by their seals: the caller hands a new
 * X25519 pair per envelope, and the ML-KEM encapsulation is fresh by its own
 * construction.
 */

import { hybridDecrypt, hybridEncrypt } from "../hybrid/HybridKem";
import { requireSameSuite, requireSessionSuite, sessionSuiteByte } from "./cipherSuite";
import { MLKEM_CIPHERTEXT_BYTES, X25519_BYTES } from "./pqxdh";
import { parseHandshakeOffer } from "./pqxdhWire";
import { decodeCredential } from "./credentialWire";
import type { SignedDeviceCredential } from "./deviceIdentity";
import { toHex } from "../utils/encoding";
import { sha256 } from "@/data/crypto/core";

/**
 * 4: the second byte is the cipher suite, and the
 * hybrid KDF that makes the seal's key takes it as `info` — the byte in the open
 * is a declaration, and the key it selects is the binding. 3 held
 * the header and the credential only, the body under a key from `RK₀` having
 * gone. An older version is refused rather than read.
 */
const WIRE_VERSION = 4;
const NONCE_BYTES = 24;

/** What the sender needs: a fresh X25519 pair for the outer seal. */
export interface OuterSealKeys {
  x25519SecretKey: Uint8Array;
  x25519PublicKey: Uint8Array;
}

/** The recipient device's published credential keys, already verified. */
interface RecipientDeviceKeys {
  x25519PublicKey: Uint8Array;
  mlkemPublicKey: Uint8Array;
}

/** The recipient's own halves of those keys. */
interface RecipientDeviceSecrets {
  x25519SecretKey: Uint8Array;
  mlkemSecretKey: Uint8Array;
}

interface SealHandshakeInput {
  /** The suite the seal's key is derived under: the handshake's own (`offer.suite`). */
  suite: number;
  /** The handshake header, already serialized by `encodeHandshakeOffer`. */
  headerBytes: Uint8Array;
  /**
   * The sender device's account-signed credential, already encoded.
   *
   * It is the answer to "which device sent this" — the device id is read from
   * it rather than carried beside it, so the two can never disagree — and the
   * proof the responder checks that answer against.
   */
  senderCredential: Uint8Array;
}

/**
 * Which handshake a header is: `SHA-256(header bytes)`, hex.
 *
 * The responder routes every message carrying that header by it — to the
 * session it produced, without looking up a prekey — so it must be computable
 * from the header alone, before anything is derived. It names the handshake,
 * not the sender: the header holds the initiator's ephemeral key, so two
 * handshakes never share one.
 */
export function handshakeIdOf(headerBytes: Uint8Array): string {
  return toHex(sha256(headerBytes));
}

function u32be(n: number): Uint8Array {
  return new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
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

function field(value: Uint8Array): Uint8Array[] {
  return [u32be(value.length), value];
}

/**
 * Seal a handshake to the device it is for.
 *
 * `outerKeys` must be FRESH per envelope: reusing an X25519 pair across
 * envelopes links them to each other on the wire, which is the property sealed
 * sender exists to deny.
 */
export function sealHandshake(
  input: SealHandshakeInput,
  recipient: RecipientDeviceKeys,
  outerKeys: OuterSealKeys,
): Uint8Array {
  const inner = concat([...field(input.headerBytes), ...field(input.senderCredential)]);
  const sealed = hybridEncrypt(
    inner,
    outerKeys,
    {
      x25519PublicKey: recipient.x25519PublicKey,
      mlkemPublicKey: recipient.mlkemPublicKey,
    },
    input.suite,
  );
  return concat([
    new Uint8Array([WIRE_VERSION, sessionSuiteByte(input.suite)]),
    ...field(sealed.senderX25519PublicKey),
    ...field(sealed.mlkemCiphertext),
    ...field(sealed.nonce),
    ...field(sealed.ciphertext),
  ]);
}

/**
 * A bootstrap seal that does not open under this device's keys, or is not one
 * well-formed seal: a fact about the bytes the sender wrote, by name, so the
 * responder catches it and nothing else.
 */
export class HandshakeSealError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HandshakeSealError";
  }
}

class Reader {
  private offset = 0;
  constructor(private readonly bytes: Uint8Array) {}

  byte(what: string): number {
    if (this.offset >= this.bytes.length)
      throw new HandshakeSealError(`openHandshake: truncated at ${what}`);
    return this.bytes[this.offset++];
  }

  field(what: string, expected?: number): Uint8Array {
    if (this.offset + 4 > this.bytes.length) {
      throw new HandshakeSealError(`openHandshake: truncated before ${what} length`);
    }
    const length =
      (this.bytes[this.offset] << 24) |
      (this.bytes[this.offset + 1] << 16) |
      (this.bytes[this.offset + 2] << 8) |
      this.bytes[this.offset + 3];
    this.offset += 4;
    if (length < 0 || this.offset + length > this.bytes.length) {
      throw new HandshakeSealError(`openHandshake: ${what} claims ${length} bytes, past the end`);
    }
    if (expected !== undefined && length !== expected) {
      throw new HandshakeSealError(
        `openHandshake: ${what} must be ${expected} bytes, got ${length}`,
      );
    }
    const value = this.bytes.slice(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }

  end(): void {
    if (this.offset !== this.bytes.length) {
      throw new HandshakeSealError(
        `openHandshake: ${this.bytes.length - this.offset} trailing byte(s)`,
      );
    }
  }
}

interface OpenedHandshake {
  headerBytes: Uint8Array;
  /** `handshakeIdOf(headerBytes)` — what the responder routes by. */
  handshakeId: string;
  /** Parsed, NOT verified: whether it is genuine is the responder's question. */
  senderCredential: SignedDeviceCredential;
}

/**
 * Open the seal: the handshake header and who sent it.
 *
 * Throws when the seal does not open under these keys or was altered — there
 * is nothing in it to act on.
 */
export function openHandshake(
  sealed: Uint8Array,
  recipient: RecipientDeviceSecrets,
): OpenedHandshake {
  const reader = new Reader(sealed);
  const version = reader.byte("version");
  if (version !== WIRE_VERSION) {
    throw new HandshakeSealError(`openHandshake: unsupported seal version ${version}`);
  }
  // The declaration, read before anything is derived: a suite this build does
  // not know is a fact about the reader and travels as itself. A session object: the seal names the handshake's suite, suite 2 included.
  const suite = requireSessionSuite(reader.byte("suite"), "handshake seal");
  const senderX25519PublicKey = reader.field("sender_x25519", X25519_BYTES);
  const mlkemCiphertext = reader.field("outer_mlkem_ct", MLKEM_CIPHERTEXT_BYTES);
  const nonce = reader.field("outer_nonce", NONCE_BYTES);
  const ciphertext = reader.field("outer_ciphertext");
  reader.end();

  const inner = hybridDecrypt(
    { senderX25519PublicKey, mlkemCiphertext, nonce, ciphertext },
    { x25519SecretKey: recipient.x25519SecretKey, mlkemSecretKey: recipient.mlkemSecretKey },
    suite,
  );
  if (!inner) {
    // Authentication failed: this seal was not made to these keys, or it was
    // altered. Either way there is nothing here to act on.
    throw new HandshakeSealError("openHandshake: the seal did not open");
  }

  const innerReader = new Reader(inner);
  const headerBytes = innerReader.field("handshake_header");
  const credentialBytes = innerReader.field("sender_credential");
  innerReader.end();
  // The suite the seal was OPENED under and the one the header inside declares
  // are one fact; the seal's key cannot have been derived under any other, so a
  // disagreement is a sender that built it wrong or an edit that was not one.
  // The header inside is read whole, version 2 (suite 1) or 3 (suite 2).
  requireSameSuite("handshake seal", parseHandshakeOffer(headerBytes).suite, suite);

  return {
    headerBytes,
    handshakeId: handshakeIdOf(headerBytes),
    senderCredential: decodeCredential(credentialBytes),
  };
}
