/**
 * What a v2 direct message looks like on the wire.
 *
 * ONE ENVELOPE PER RECIPIENT DEVICE, EACH TRAVELLING ALONE
 *
 * A ratchet exists between two DEVICES, so a message is encrypted
 * separately for every device on the peer's signed roster, and for every other
 * device of our own — a send is a fan-out, locked to the SENDER. Each
 * envelope travels alone: a deposit to that device's mailbox, a device
 * mail, a call frame's own entry. The JSON fan-out payload that once carried them
 * together in a `message.create` (`{type: "direct", v: 5, suite, to}`) is deleted
 * with its last writer and reader, not given a version 6.
 *
 * THREE KINDS OF ENVELOPE, NAMED RATHER THAN GUESSED
 *
 * A device that has not answered our handshake gets a HANDSHAKE envelope: the
 * sealed handshake header in front of the ratchet message —
 * on every message until it answers, the first one included. A device that
 * has gets a RATCHET envelope, and a responder that still owes the initiator
 * its key-confirmation proof puts the proof in front (CONFIRM). The kind is one byte at the
 * front instead of something the receiver infers by trying: a receiver that
 * guesses will eventually guess wrong on a malformed envelope and report the
 * wrong failure.
 *
 * Kind 1 — the first-message-only bootstrap, whose body was sealed under a key
 * from `RK₀` — is retired: an unknown kind, refused by name.
 */

/** `messages.encryption_version` for a v2 direct message. */
export const DIRECT_V2_ENCRYPTION_VERSION = 4;

export const ENVELOPE_RATCHET = 2;
/** A ratchet message with the key confirmation in front of it. */
export const ENVELOPE_CONFIRM = 3;
/** A ratchet message with the sealed handshake in front of it. */
export const ENVELOPE_HANDSHAKE = 4;

type EnvelopeKind = typeof ENVELOPE_RATCHET | typeof ENVELOPE_CONFIRM | typeof ENVELOPE_HANDSHAKE;

class DirectEnvelopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DirectEnvelopeError";
  }
}

/** A ratchet message as it travels: the sealed header, then the body. */
interface RatchetMessageBytes {
  header: Uint8Array;
  body: Uint8Array;
}

function u32(value: number): Uint8Array {
  return new Uint8Array([
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ]);
}

function readU32(bytes: Uint8Array, offset: number, what: string): number {
  if (offset + 4 > bytes.length) {
    throw new DirectEnvelopeError(`envelope truncated before ${what} length`);
  }
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

/**
 * Frame a ratchet message.
 *
 * The header is length-framed and the body takes the rest: the header is
 * fixed-shape and the body is not, so one length is enough and a second would
 * be a second thing that can disagree with reality.
 */
export function encodeRatchetEnvelope(message: RatchetMessageBytes): Uint8Array {
  const out = new Uint8Array(1 + 4 + message.header.length + message.body.length);
  out[0] = ENVELOPE_RATCHET;
  out.set(u32(message.header.length), 1);
  out.set(message.header, 5);
  out.set(message.body, 5 + message.header.length);
  return out;
}

export function decodeRatchetEnvelope(envelope: Uint8Array): RatchetMessageBytes {
  if (envelope.length === 0 || envelope[0] !== ENVELOPE_RATCHET) {
    throw new DirectEnvelopeError("not a ratchet envelope");
  }
  const headerLength = readU32(envelope, 1, "header");
  if (5 + headerLength > envelope.length) {
    throw new DirectEnvelopeError(`envelope header claims ${headerLength} bytes, past the end`);
  }
  return {
    header: envelope.slice(5, 5 + headerLength),
    body: envelope.slice(5 + headerLength),
  };
}

/**
 * The sealed handshake (`sealHandshake`), then the ratchet message exactly as
 * `encodeRatchetEnvelope` produced it.
 *
 * The seal goes FIRST: it is what tells the responder which session the
 * ratchet message belongs to, and it is routed on before anything
 * else is read.
 */
export function encodeHandshakeEnvelope(
  sealedHandshake: Uint8Array,
  ratchetEnvelope: Uint8Array,
): Uint8Array {
  const out = new Uint8Array(1 + 4 + sealedHandshake.length + ratchetEnvelope.length);
  out[0] = ENVELOPE_HANDSHAKE;
  out.set(u32(sealedHandshake.length), 1);
  out.set(sealedHandshake, 5);
  out.set(ratchetEnvelope, 5 + sealedHandshake.length);
  return out;
}

export function decodeHandshakeEnvelope(envelope: Uint8Array): {
  sealedHandshake: Uint8Array;
  ratchetEnvelope: Uint8Array;
} {
  if (envelope.length === 0 || envelope[0] !== ENVELOPE_HANDSHAKE) {
    throw new DirectEnvelopeError("not a handshake envelope");
  }
  const sealedLength = readU32(envelope, 1, "handshake");
  if (5 + sealedLength > envelope.length) {
    throw new DirectEnvelopeError(`handshake claims ${sealedLength} bytes, past the end`);
  }
  return {
    sealedHandshake: envelope.slice(5, 5 + sealedLength),
    ratchetEnvelope: envelope.slice(5 + sealedLength),
  };
}

/**
 * The responder's first message back: the key confirmation, sealed, then the
 * ratchet message exactly as `encodeRatchetEnvelope` produced it.
 *
 * The confirmation goes FIRST and is checked first. The initiator must be able
 * to say "the responder derived a different root" without having touched its
 * ratchet — a check that only runs after a successful decrypt can never
 * explain a failed one.
 */
export function encodeConfirmEnvelope(
  sealedConfirmation: Uint8Array,
  ratchetEnvelope: Uint8Array,
): Uint8Array {
  const out = new Uint8Array(1 + 4 + sealedConfirmation.length + ratchetEnvelope.length);
  out[0] = ENVELOPE_CONFIRM;
  out.set(u32(sealedConfirmation.length), 1);
  out.set(sealedConfirmation, 5);
  out.set(ratchetEnvelope, 5 + sealedConfirmation.length);
  return out;
}

export function decodeConfirmEnvelope(envelope: Uint8Array): {
  sealedConfirmation: Uint8Array;
  ratchetEnvelope: Uint8Array;
} {
  if (envelope.length === 0 || envelope[0] !== ENVELOPE_CONFIRM) {
    throw new DirectEnvelopeError("not a confirmation envelope");
  }
  const sealedLength = readU32(envelope, 1, "confirmation");
  if (5 + sealedLength > envelope.length) {
    throw new DirectEnvelopeError(`confirmation claims ${sealedLength} bytes, past the end`);
  }
  return {
    sealedConfirmation: envelope.slice(5, 5 + sealedLength),
    ratchetEnvelope: envelope.slice(5 + sealedLength),
  };
}

/** Which kind an envelope is, before committing to a way of opening it. */
export function envelopeKind(envelope: Uint8Array): EnvelopeKind {
  if (envelope.length === 0) throw new DirectEnvelopeError("empty envelope");
  const kind = envelope[0];
  if (kind === 1) {
    // The retired first-message bootstrap (see the header). Named, so the log
    // says "an older build's first message" rather than "corrupt".
    throw new DirectEnvelopeError(
      "retired bootstrap envelope (kind 1): an older build's first message",
    );
  }
  if (kind !== ENVELOPE_RATCHET && kind !== ENVELOPE_CONFIRM && kind !== ENVELOPE_HANDSHAKE) {
    throw new DirectEnvelopeError(`unknown envelope kind ${kind}`);
  }
  return kind;
}
