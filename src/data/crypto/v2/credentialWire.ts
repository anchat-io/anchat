/**
 * The wire form of a signed device credential, as it travels inside the
 * sealed layer of a bootstrap envelope.
 *
 * WHY A CREDENTIAL TRAVELS AT ALL
 *
 * The responder of a handshake learns the initiator's identity key `IK_i` from
 * the header, and an earlier build took that key on the transport's word:
 * nothing tied it to the account the message claimed to come from. The
 * credential is what ties it — the sender's ACCOUNT key signed these exact
 * device keys, and the sender's roster lists this exact credential — so a
 * first message carries the proof of who wrote it instead of leaving the
 * responder to ask the gateway, which is the party the proof is against.
 *
 * Carried inside the outer seal, never beside it: a credential names an
 * account, and a first-contact envelope that named its sender in the clear is
 * the deanonymization the sealed handshake exists to prevent.
 *
 * STRICT, LIKE EVERY OTHER V2 READER. A version byte first, every field
 * length-framed, every key the length its algorithm defines, no trailing byte.
 * A credential that cannot be read exactly is one no handshake may rest on.
 */

import { requireKnownSuite, suiteByte } from "./cipherSuite";
import { canonicalBytes, DELIVERY_KEYS_HASH_BYTES } from "./canonical";
import type { SignedDeviceCredential } from "./deviceIdentity";
import { MLKEM_PUBLIC_BYTES, X25519_BYTES } from "./pqxdh";
import { parseStrictTime } from "./strictTime";

/**
 * 2: the cipher suite is the byte after the
 * version, and the credential's canonical signed bytes carry it as well.
 * 3: the delivery-key commitment is framed after
 * the three keys. A version-2 credential is refused by name, never read: it
 * carries no commitment, and the label it was signed under is retired.
 */
const WIRE_VERSION = 3;
/** The 4.4 form: read by no build, named so its refusal says so. */
const RETIRED_WIRE_VERSION = 2;
const ED25519_PUBLIC_BYTES = 32;
const ED25519_SIGNATURE_BYTES = 64;

const dec = new TextDecoder("utf-8", { fatal: true });

export function encodeCredential(credential: SignedDeviceCredential): Uint8Array {
  const framed = canonicalBytes([
    credential.userId,
    credential.deviceId,
    credential.ed25519Pub,
    credential.x25519Pub,
    credential.mlkemPub,
    credential.deliveryKeysHash,
    credential.createdAt,
    credential.expiresAt,
    credential.accountSig,
  ]);
  const out = new Uint8Array(2 + framed.length);
  out[0] = WIRE_VERSION;
  out[1] = suiteByte(credential.suite);
  out.set(framed, 2);
  return out;
}

/**
 * Bytes that are not exactly one well-formed credential (`decodeCredential`): a
 * fact about what the sender wrote, by name, so a reader catches it and nothing
 * else.
 */
export class CredentialWireError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CredentialWireError";
  }
}

class Reader {
  private offset = 0;
  constructor(private readonly bytes: Uint8Array) {}

  byte(): number {
    if (this.offset >= this.bytes.length) throw new CredentialWireError("credentialWire: empty");
    return this.bytes[this.offset++];
  }

  field(what: string, expected?: number): Uint8Array {
    if (this.offset + 4 > this.bytes.length) {
      throw new CredentialWireError(`credentialWire: truncated before ${what}`);
    }
    const b = this.bytes;
    const o = this.offset;
    const length = ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
    this.offset += 4;
    if (this.offset + length > b.length) {
      throw new CredentialWireError(`credentialWire: ${what} claims ${length} bytes, past the end`);
    }
    if (expected !== undefined && length !== expected) {
      throw new CredentialWireError(
        `credentialWire: ${what} must be ${expected} bytes, got ${length}`,
      );
    }
    const value = b.slice(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }

  text(what: string): string {
    const raw = this.field(what);
    if (raw.length === 0) throw new CredentialWireError(`credentialWire: ${what} is empty`);
    // The decoder's own error is a `TypeError`, which no reader of a sender's bytes
    // catches: invalid UTF-8 is a fact about what the sender wrote, and
    // travels by this module's name.
    // MUTATION: `dec.decode(raw)` unwrapped — a handshake whose credential names its
    // user in invalid UTF-8 throws out of the opener and stops the mailbox at it.
    try {
      return dec.decode(raw);
    } catch {
      throw new CredentialWireError(`credentialWire: ${what} is not valid UTF-8`);
    }
  }

  /** A time, in the one spelling anything signed may carry. */
  time(what: string): string {
    const value = this.text(what);
    try {
      parseStrictTime(value, what);
    } catch (err) {
      throw new CredentialWireError(`credentialWire: ${(err as Error).message}`);
    }
    return value;
  }

  end(): void {
    if (this.offset !== this.bytes.length) {
      throw new CredentialWireError(
        `credentialWire: ${this.bytes.length - this.offset} trailing byte(s)`,
      );
    }
  }
}

/** Parse; throws on anything that is not exactly one well-formed credential. */
export function decodeCredential(bytes: Uint8Array): SignedDeviceCredential {
  const reader = new Reader(bytes);
  const version = reader.byte();
  if (version !== WIRE_VERSION) {
    throw new CredentialWireError(
      version === RETIRED_WIRE_VERSION
        ? `credentialWire: version ${version} is retired (no delivery-key commitment)`
        : `credentialWire: unknown version ${version}`,
    );
  }
  const credential: SignedDeviceCredential = {
    // Read before any key: a suite this build does not know is a fact about the
    // reader and travels as itself (`UnsupportedSuiteError`).
    suite: requireKnownSuite(reader.byte(), "device credential"),
    userId: reader.text("user_id"),
    deviceId: reader.text("device_id"),
    ed25519Pub: reader.field("ed25519_pub", ED25519_PUBLIC_BYTES),
    x25519Pub: reader.field("x25519_pub", X25519_BYTES),
    mlkemPub: reader.field("mlkem_pub", MLKEM_PUBLIC_BYTES),
    deliveryKeysHash: reader.field("delivery_keys_hash", DELIVERY_KEYS_HASH_BYTES),
    createdAt: reader.time("created_at"),
    expiresAt: reader.time("expires_at"),
    accountSig: reader.field("account_sig", ED25519_SIGNATURE_BYTES),
  };
  reader.end();
  return credential;
}
