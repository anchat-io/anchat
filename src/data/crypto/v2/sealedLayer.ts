/**
 * The layer every message-domain plaintext sits in, inside the seal.
 *
 *   padded( canonicalBytes([ extensions, content ]) )
 *
 * Two things live in it that the content itself should not have to know:
 *
 * PADDING (`padding.ts`). Before sealing, the layer is padded to its profile's
 * size; after opening, the pad is checked and stripped. Every sealer and every
 * opener of a message-domain plaintext goes through here, so there is no path
 * that skips the pad and no reader that forgets to look for it.
 *
 * A SLOT FOR SEALED SENDER. Sealed sender puts a sender certificate INSIDE the sealed
 * layer, where the network cannot read it and the recipient checks it after
 * opening. The slot is part of the format today and empty: a typed list of
 * `(type, value)` extensions. Adding the certificate made it one more
 * known type — no change to any envelope, payload or reader that exists now.
 *
 * TWO TYPES ARE KNOWN: 1, the sender certificate
 * (`senderCert.ts`), and 2, `sealed_at` — the unix milliseconds at which the
 * sealer sealed, which the certificate is judged against. They come together:
 * one without the other is a certificate nobody can check
 * (`SENDER_CERT_MALFORMED`). Extensions are written in ascending type, each at
 * most once, so a layer has one encoding; a repeat or a pair out of order is
 * `SealedLayerError`.
 *
 * AN UNKNOWN EXTENSION IS REFUSED BY NAME. A reader that skipped what it did not
 * understand would accept a message whose sender certificate it could not check
 * as if it carried none; refusing is the only reading that does not turn a
 * future security field into a field an old build ignores.
 */

import { canonicalBytes, parseCanonical } from "./canonical";
import { readSealedAt, sealedAtBytes, SenderCertError } from "./senderCert";
import {
  padPlaintext,
  readPadded,
  requirePaddedTotal,
  unpadPlaintext,
  type PaddingProfile,
} from "./padding";

/** The sender certificate (`senderCert.ts`). */
const EXT_SENDER_CERT = 1;
/** `sealed_at`, unix milliseconds, canonical decimal. */
const EXT_SEALED_AT = 2;

/** Extension types a build understands. */
const KNOWN_EXTENSION_TYPES: ReadonlySet<number> = new Set<number>([
  EXT_SENDER_CERT,
  EXT_SEALED_AT,
]);

const NO_EXTENSIONS = new Uint8Array(0);

/** What a sealer puts in the slot: the certificate and `sealed_at`, together. */
export interface SealedExtensions {
  /** Extension 1's bytes (`mintSenderCert`). */
  senderCert: Uint8Array;
  /** When this layer was sealed, unix milliseconds (server time). */
  sealedAtMs: number;
}

/** What an opener found in the slot; both absent, or both present. */
export interface OpenedExtensions {
  senderCert?: Uint8Array;
  sealedAtMs?: number;
}

function extensionBytes(extensions: SealedExtensions | undefined): Uint8Array {
  if (!extensions) return NO_EXTENSIONS;
  if (extensions.senderCert.length === 0) {
    throw new SenderCertError("SENDER_CERT_MALFORMED", "an empty certificate");
  }
  // Ascending type, each once: the one encoding of this slot.
  return canonicalBytes([
    String(EXT_SENDER_CERT),
    extensions.senderCert,
    String(EXT_SEALED_AT),
    sealedAtBytes(extensions.sealedAtMs),
  ]);
}

/**
 * The extension slot on its own, for a carrier that is not a sealed layer: a
 * group deposit (`deposit.ts` kind 0x20) puts the certificate beside the
 * sender-chain ciphertext, in the one encoding this slot has.
 */
export function encodeExtensionSlot(extensions: SealedExtensions): Uint8Array {
  return extensionBytes(extensions);
}

/** `encodeExtensionSlot` read back, with every rule of the layer's slot (ascending, known, paired). */
export function readExtensionSlot(bytes: Uint8Array): OpenedExtensions {
  return readExtensions(bytes);
}

export class SealedLayerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SealedLayerError";
  }
}

/**
 * Marker in the message of `UnknownSealedExtensionError`, for the same reason
 * `UNSUPPORTED_SUITE` exists: the error crosses boundaries that keep only the
 * message, and the render path tells "update the app" from "damaged" by it.
 */
export const UNSUPPORTED_SEALED_EXTENSION = "UNSUPPORTED_SEALED_EXTENSION";

/** A sealed-layer extension of a type this build does not know. */
export class UnknownSealedExtensionError extends Error {
  readonly type: number;
  constructor(type: number) {
    super(
      `sealed layer carries extension type ${type}, which this version cannot read [${UNSUPPORTED_SEALED_EXTENSION}]`,
    );
    this.name = "UnknownSealedExtensionError";
    this.type = type;
  }
}

/** `content` inside the layer, padded to `profile`, with the sender's extensions when given. */
export function sealLayer(
  content: Uint8Array,
  profile: PaddingProfile,
  extensions?: SealedExtensions,
): Uint8Array {
  return padPlaintext(canonicalBytes([extensionBytes(extensions), content]), profile);
}

/**
 * The content inside a layer: pad checked and stripped (`PaddingError`), the
 * extension slot read (`UnknownSealedExtensionError`, `SealedLayerError`).
 * The extensions are read and checked, and not returned: a reader that judges
 * the sender certificate opens with `openLayerWithExtensions`.
 */
export function openLayer(bytes: Uint8Array, profile: PaddingProfile): Uint8Array {
  return openLayerWithExtensions(bytes, profile).content;
}

/** `openLayer`, with what the extension slot holds. */
export function openLayerWithExtensions(
  bytes: Uint8Array,
  profile: PaddingProfile,
): { content: Uint8Array; extensions: OpenedExtensions } {
  return layerParts(unpadPlaintext(bytes, profile));
}

/**
 * A CONTROL layer, opened: the control size is the one of the suite the content
 * is bound to, and the suite is INSIDE the content — so the data is read first
 * (length field and zero pad checked), `controlBytesOf` reads the suite out of
 * the content and answers its size (throwing the suite's own refusal when it is
 * missing or unknown), and only then is the total judged against it. The suite
 * sits under the AEAD that carried these bytes, so the size cannot be steered by
 * anyone who could not already forge the plaintext.
 */
export function openControlLayer(
  bytes: Uint8Array,
  controlBytesOf: (content: Uint8Array) => PaddingProfile,
): Uint8Array {
  return openControlLayerWithExtensions(bytes, controlBytesOf).content;
}

/** `openControlLayer`, with what the extension slot holds. */
export function openControlLayerWithExtensions(
  bytes: Uint8Array,
  controlBytesOf: (content: Uint8Array) => PaddingProfile,
): { content: Uint8Array; extensions: OpenedExtensions } {
  const data = readPadded(bytes);
  const parts = layerParts(data);
  requirePaddedTotal(controlBytesOf(parts.content), data.length, bytes.length);
  return parts;
}

function layerParts(data: Uint8Array): { content: Uint8Array; extensions: OpenedExtensions } {
  let fields: Uint8Array[];
  try {
    fields = parseCanonical(data);
  } catch (err) {
    throw new SealedLayerError(err instanceof Error ? err.message : String(err));
  }
  if (fields.length !== 2) {
    throw new SealedLayerError(
      `sealed layer holds ${fields.length} fields, not extensions and content`,
    );
  }
  return { content: fields[1], extensions: readExtensions(fields[0]) };
}

function readExtensions(bytes: Uint8Array): OpenedExtensions {
  let entries: Uint8Array[];
  try {
    entries = parseCanonical(bytes);
  } catch (err) {
    throw new SealedLayerError(`extensions: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (entries.length % 2 !== 0) {
    throw new SealedLayerError("extensions are not a list of (type, value) pairs");
  }
  const found: OpenedExtensions = {};
  let last = -1;
  for (let i = 0; i < entries.length; i += 2) {
    const raw = new TextDecoder().decode(entries[i]);
    if (!/^(0|[1-9][0-9]{0,8})$/.test(raw)) {
      throw new SealedLayerError("an extension type is not a decimal number");
    }
    const type = Number(raw);
    // One encoding per layer: ascending, each type once. Judged before the type
    // is looked up, so a repeated unknown type is a malformed layer, not a
    // message for a newer build.
    if (type <= last) {
      throw new SealedLayerError(
        type === last
          ? `extension type ${type} appears twice`
          : "extensions are not in ascending type",
      );
    }
    last = type;
    if (!KNOWN_EXTENSION_TYPES.has(type)) throw new UnknownSealedExtensionError(type);
    const value = entries[i + 1];
    if (type === EXT_SENDER_CERT) found.senderCert = value;
    else found.sealedAtMs = readSealedAt(value);
  }
  if ((found.senderCert === undefined) !== (found.sealedAtMs === undefined)) {
    throw new SenderCertError(
      "SENDER_CERT_MALFORMED",
      "a certificate without sealed_at, or the reverse",
    );
  }
  return found;
}
