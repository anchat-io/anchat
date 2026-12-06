/**
 * Size padding of every sealed body.
 *
 * WHAT THE NETWORK SAW
 *
 * A body was `JSON.stringify` → seal → base64, so its length told a storage node
 * what kind of message it was and how long the text had been. Padding runs
 * INSIDE the seal, before it: what the node holds is the padded length, and the
 * length of what was really written is a secret under the same key as the text.
 *
 * TWO PROFILES, AND WHY THERE ARE TWO
 *
 * - `content` — a chat message. Padmé (Kerschbaum, PETS 2019): round the length
 *   up so that its binary representation keeps only the leading `log2 log2 L`
 *   bits of precision. At most 12% overhead, and a message leaks
 *   `O(log log L)` bits of its length instead of all of them. Under
 *   `CONTENT_MIN_BYTES` everything is one size: the framing of a body (ids,
 *   devices, times) already runs to a few hundred bytes, and Padmé's fine steps
 *   at that scale would tell "ok" from "ok, see you at 6".
 * - `control` — sender-key distribution and rotation, an archive key share, a
 *   session confirmation, a key answer to a retry. These are the messages whose
 *   existence is the secret: a membership change must not be told from another
 *   by its length. One size, the CIPHER SUITE'S `controlBytes`, a Padmé fixed
 *   point (`padmeLength(n) === n`: a power of two is one kind, suite 2's 1408
 *   another), so a control message is the same length as a content message
 *   that grew to that bucket. A control is EXACTLY that size: one that would
 *   not fit is refused by name (`ControlTooLargeError`), never padded past it.
 *
 *   A CALL FRAME IS NOT CONTROL. The relay that delivers it reads its `type`
 *   (`signaling-relay` takes `message.type` in the clear, and the outer
 *   envelope of every frame names it, `CallSignaling.envelope`), so a size
 *   that hid the type from the network would hide it from nobody. A frame is
 *   padded as content: the cost of a Padmé class, not of the largest SDP.
 *
 * THE FORMAT IS ONE ENCODING PER PLAINTEXT
 *
 *   u32be(length) ‖ data ‖ zeros
 *
 * and the total is a function of `length` alone (`paddedLength`). The opener
 * recomputes it and refuses any other total, and refuses a non-zero pad byte:
 * there is exactly one valid padded form of a plaintext, so the pad cannot
 * carry a covert channel and two byte strings never open to the same data.
 *
 * A MALFORMED PAD IS ITS OWN FACT. It is `PaddingError` with a `code`, never a
 * decrypt failure (the box opened — the sender built it wrong) and never a
 * silent trim.
 *
 * WHAT IS NOT HIDDEN: attachments (their size is observable on the storage
 * network), the number of envelopes in a fan-out, and which
 * KIND of envelope it is (handshake, confirmation or ratchet message) — that
 * byte and the sealed handshake in front of it are outside this seal.
 */

/** Everything below this framed length is padded to exactly this many bytes. */
export const CONTENT_MIN_BYTES = 1024;

/**
 * The control size is a property of the SUITE (`CURRENT_SUITE.controlBytes`,
 * `cipherSuite.ts`), never a constant of the padding: a later suite with larger
 * signatures or keys raises its own size with no change to this format, and the
 * opener takes the size from the suite the plaintext is bound to
 * (`sealedLayer.ts` `openControlLayer`).
 *
 * `controlProfile(n)` is the profile for a suite whose size is `n`. A control
 * plaintext is exactly `n` bytes. One that would be larger is refused by name
 * (`ControlTooLargeError`): padded to a multiple of `n`, as it once
 * was, it was a control the size of two, which told its kind to every node that
 * held it. Every control label has a declared maximum checked when the event is
 * planned (`dmEvent.ts`), so a refusal here is a writer's bug, seen by a spec.
 */
export interface ControlProfile {
  readonly kind: "control";
  readonly bytes: number;
}

export function controlProfile(bytes: number): ControlProfile {
  if (!Number.isInteger(bytes) || bytes <= 0 || padmeLength(bytes) !== bytes) {
    throw new Error(`controlProfile: ${bytes} is not a Padmé fixed point`);
  }
  return { kind: "control", bytes };
}

/** A plaintext this build will pad: far beyond any message, well inside a u32. */
const MAX_PADDED_INPUT = 64 * 1024 * 1024;

export type PaddingProfile = "content" | ControlProfile;

type PaddingCode =
  /** The bytes end before the length they announce, or before the length field. */
  | "pad-truncated"
  /** The total is not the one this plaintext's length defines. */
  | "pad-length"
  /** A byte after the data is not zero. */
  | "pad-not-zero";

/**
 * A control plaintext that does not fit its control size: refused, never padded past it
 * (`control-too-large`). A fact about the WRITER: the payload, its certificate and its
 * framing are larger than the suite's `controlBytes`.
 */
export class ControlTooLargeError extends Error {
  constructor(message: string) {
    super(`${message} [control-too-large]`);
    this.name = "ControlTooLargeError";
  }
}

export class PaddingError extends Error {
  readonly code: PaddingCode;
  constructor(code: PaddingCode, message: string) {
    super(`padding: ${message} [${code}]`);
    this.name = "PaddingError";
    this.code = code;
  }
}

/**
 * Padmé: the smallest length ≥ `length` whose binary form has at most
 * `floor(log2(floor(log2 length)) + 1)` significant bits after the leading one.
 */
export function padmeLength(length: number): number {
  if (!Number.isInteger(length) || length < 0 || length > MAX_PADDED_INPUT) {
    throw new Error(`padmeLength: ${length} is not a length this build pads`);
  }
  if (length < 2) return length;
  const e = 31 - Math.clz32(length); // floor(log2 length)
  const s = 32 - Math.clz32(e); // floor(log2 e) + 1
  const step = 2 ** (e - s);
  return Math.ceil(length / step) * step;
}

/** The total size of a padded form whose framed content is `framed` bytes. */
function paddedLength(profile: PaddingProfile, framed: number): number {
  if (profile === "content") return padmeLength(Math.max(framed, CONTENT_MIN_BYTES));
  // MUTATION: `Math.ceil(framed / bytes) * bytes` — an oversize control is padded to two
  // control sizes, and its length names what it is.
  if (framed > profile.bytes) {
    throw new ControlTooLargeError(
      `padding: a control of ${framed} framed bytes does not fit ${profile.bytes}`,
    );
  }
  return profile.bytes;
}

/** `content` or `control`, for a message that names the profile. */
function profileName(profile: PaddingProfile): string {
  return profile === "content" ? "content" : "control";
}

export function padPlaintext(data: Uint8Array, profile: PaddingProfile): Uint8Array {
  if (data.length > MAX_PADDED_INPUT) {
    throw new Error(`padPlaintext: ${data.length} bytes is past what a message may carry`);
  }
  const out = new Uint8Array(paddedLength(profile, 4 + data.length));
  new DataView(out.buffer).setUint32(0, data.length);
  out.set(data, 4);
  return out;
}

/**
 * What a padded form says before its TOTAL is judged: the data it frames, with
 * the length field read and every pad byte checked to be zero. The total is
 * judged by `requirePaddedTotal`, once the profile is known — for a control
 * plaintext the size comes from the suite INSIDE the data, which cannot be read
 * before the data is.
 */
export function readPadded(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 4) throw new PaddingError("pad-truncated", "no room for the length");
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
  if (4 + length > bytes.length) {
    throw new PaddingError("pad-truncated", `announces ${length} bytes, holds ${bytes.length - 4}`);
  }
  for (let i = 4 + length; i < bytes.length; i++) {
    if (bytes[i] !== 0) throw new PaddingError("pad-not-zero", `byte ${i} of the pad is not zero`);
  }
  return bytes.slice(4, 4 + length);
}

/** The total a plaintext of `length` bytes pads to is the one `profile` defines. */
export function requirePaddedTotal(profile: PaddingProfile, length: number, total: number): void {
  // A control is exactly its size: a sender's oversize one is a malformed pad, by name.
  if (profile !== "content" && 4 + length > profile.bytes) {
    throw new PaddingError(
      "pad-length",
      `a control plaintext of ${length} bytes does not fit ${profile.bytes}, this is ${total}`,
    );
  }
  const expected = paddedLength(profile, 4 + length);
  if (total !== expected) {
    throw new PaddingError(
      "pad-length",
      `a ${profileName(profile)} plaintext of ${length} bytes pads to ${expected}, this is ${total}`,
    );
  }
}

/** The data inside a padded form, or the named reason it is not one. */
export function unpadPlaintext(bytes: Uint8Array, profile: PaddingProfile): Uint8Array {
  const data = readPadded(bytes);
  requirePaddedTotal(profile, data.length, bytes.length);
  return data;
}
