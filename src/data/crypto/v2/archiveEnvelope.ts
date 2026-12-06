/**
 * What an archive message looks like on the wire.
 *
 * The same shape as a group message and for the same reason — one ciphertext
 * everybody reads, no per-recipient addressing — with one field exchanged and
 * one added, and both differences say what the archive is:
 *
 *   `epoch` + `n` become `key_id`. A sender key is a position in a chain, so a
 *   reader needs to know how far along it is. An archive key is a key: there is
 *   no chain, nothing is spent, and the only question is WHICH key. Naming it
 *   by the hash of its own bytes means a reader can verify the answer.
 *
 *   `nonce` is carried. A ratchet derives a fresh nonce with every step; here
 *   the per-message key is the same for every message from one sender under one
 *   key, so the nonce is what separates them. XSalsa20's 24 bytes are sized to
 *   be chosen at random for exactly this.
 *
 * THE CONTEXT IS CLEARTEXT, BY NECESSITY AND BY DESIGN — as for group messages. A reader
 * must know which key and which sender before it can derive anything, so those
 * fields travel in the open. They are not a leak being tolerated: they are
 * bound into the message key and covered by the signature, so naming a
 * different group, key or sender produces something nobody can open and nobody
 * can verify.
 *
 * What is NOT here is the recipient list. An archive message says who wrote it,
 * never who reads it.
 */

import { fromBase64, toBase64 } from "../utils/encoding";
import { requireKnownSuite, suiteRefusalVerdict, unhandledSuiteRefusal } from "./cipherSuite";
import { ARCHIVE_KEY_ID_BYTES, type ArchiveMessage } from "./archiveKey";

/** `messages.encryption_version` for an archive message. */
export const ARCHIVE_ENCRYPTION_VERSION = 6;

/**
 * The `v` inside the payload — independent of the column. 7: the body under the archive key is bound to its message; a v6 body
 * is not, and is not read.
 */
const PAYLOAD_VERSION = 7;

/**
 * Why a payload is not read (a parser of bytes a peer
 * controls returns a verdict, never throws).
 *
 * Two facts, never one:
 *   - `archive-payload-malformed` — the bytes are not an archive message this
 *     protocol defines (not JSON, a field missing or of the wrong size, a
 *     session suite: detail `wrong-scope: …`). Final:
 *     no key, roster or update will make them one.
 *   - `unsupported-suite` — the payload names a suite this build cannot read.
 *     A fact about the reader (see `UnsupportedSuiteError`), kept apart so it
 *     is never told as damage.
 */
export type ArchivePayloadRefusal =
  | { ok: false; reason: "archive-payload-malformed"; detail: string }
  | { ok: false; reason: "unsupported-suite"; detail: string; suite: number };

export type ArchivePayloadParse = { ok: true; message: ArchiveMessage } | ArchivePayloadRefusal;

export function encodeArchivePayload(message: ArchiveMessage): string {
  return JSON.stringify({
    type: "archive",
    v: PAYLOAD_VERSION,
    suite: message.context.suite,
    group_id: message.context.groupId,
    key_id: toBase64(message.context.keyId),
    sender_user_id: message.context.senderUserId,
    sender_device_id: message.context.senderDeviceId,
    nonce: toBase64(message.nonce),
    ciphertext: toBase64(message.ciphertext),
    signature: toBase64(message.signature),
  });
}

/**
 * Read one back.
 *
 * Strict, and it refuses rather than salvaging: every field here is an input to
 * the key derivation and the signature check, so a payload this cannot read
 * exactly is one whose context cannot be trusted to describe its own
 * ciphertext — and deriving from a guess is how a binding becomes decoration.
 *
 * NEVER THROWS for anything the payload holds. The bytes are a peer's, and a
 * throw here used to stop every row of an archive reopen pass behind one bad
 * row. The verdict is the caller's to record against that row alone.
 */
export function parseArchivePayload(json: string): ArchivePayloadParse {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return malformed("not valid JSON");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return malformed("not an object");
  }
  const p = raw as Record<string, unknown>;
  if (p.type !== "archive") return malformed("not of type archive");
  if (p.v !== PAYLOAD_VERSION) return malformed(`version ${String(p.v)}`);

  // A suite this build cannot read is a fact about the build, not a fault in
  // the payload, and it must reach the caller as itself. Every other refusal of
  // the registry is the writer's: a session suite on an archive payload
  // is `wrong-scope`, never "update the app" and never a throw.
  let suite: number;
  try {
    suite = requireKnownSuite(p.suite, "archive payload");
  } catch (err) {
    const refusal = suiteRefusalVerdict(err);
    if (refusal === null) throw err;
    switch (refusal.kind) {
      case "unsupported":
        return {
          ok: false,
          reason: "unsupported-suite",
          detail: refusal.error.message,
          suite: refusal.suite,
        };
      case "wrong-scope":
        return malformed(`wrong-scope: ${refusal.error.message}`);
      case "missing":
      case "mismatch":
        return malformed(refusal.error.message);
      default:
        return unhandledSuiteRefusal(refusal);
    }
  }

  const groupId = text(p.group_id);
  const senderUserId = text(p.sender_user_id);
  const senderDeviceId = text(p.sender_device_id);
  if (groupId === null) return malformed("group_id must be a non-empty string");
  if (senderUserId === null) return malformed("sender_user_id must be a non-empty string");
  if (senderDeviceId === null) return malformed("sender_device_id must be a non-empty string");

  // Sized here, not by the reader: a key id of another length would be looked
  // up, never found, and wanted from the members for ever; a nonce of another
  // length throws inside the AEAD.
  const keyId = bytes(p.key_id, ARCHIVE_KEY_ID_BYTES);
  if (keyId === null) return malformed(`key_id must be ${ARCHIVE_KEY_ID_BYTES} bytes of base64`);
  const nonce = bytes(p.nonce, ARCHIVE_NONCE_BYTES);
  if (nonce === null) return malformed(`nonce must be ${ARCHIVE_NONCE_BYTES} bytes of base64`);
  const signature = bytes(p.signature, ARCHIVE_SIGNATURE_BYTES);
  if (signature === null) {
    return malformed(`signature must be ${ARCHIVE_SIGNATURE_BYTES} bytes of base64`);
  }
  const ciphertext = bytes(p.ciphertext, null);
  if (ciphertext === null) return malformed("ciphertext must be non-empty base64");

  return {
    ok: true,
    message: {
      context: { suite, groupId, keyId, senderUserId, senderDeviceId },
      nonce,
      ciphertext,
      signature,
    },
  };
}

/** True when a stored `encrypted_content` is an archive message. */
export function isArchivePayload(encryptedContent: string): boolean {
  // Never throws, and never looks at the suite — deciding WHICH reader owns a
  // row must not depend on the row being readable by it. See isDirectV2Payload
  // for the full argument.
  if (!encryptedContent.startsWith("{")) return false;
  try {
    const raw = JSON.parse(encryptedContent) as { type?: unknown; v?: unknown };
    return raw?.type === "archive" && raw?.v === PAYLOAD_VERSION;
  } catch {
    return false;
  }
}

/**
 * The key id a stored payload names, without opening anything.
 *
 * This is how a device discovers it is missing a key: the row is here, the id
 * is here, and the key is not. What it does with that — publish a want — needs
 * only this much, so this much is separated out.
 */
export function archiveKeyIdOf(encryptedContent: string): Uint8Array | null {
  if (!isArchivePayload(encryptedContent)) return null;
  try {
    const raw = JSON.parse(encryptedContent) as { key_id?: unknown };
    if (typeof raw.key_id !== "string" || raw.key_id === "") return null;
    return fromBase64(raw.key_id);
  } catch {
    return null;
  }
}

/** XSalsa20's nonce. */
const ARCHIVE_NONCE_BYTES = 24;
/** An Ed25519 signature. */
const ARCHIVE_SIGNATURE_BYTES = 64;

function malformed(detail: string): ArchivePayloadRefusal {
  return { ok: false, reason: "archive-payload-malformed", detail: `archive payload ${detail}` };
}

function text(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/**
 * Canonical standard base64 of exactly `length` bytes (any non-zero length when
 * null), or null. `Buffer.from(…, "base64")` skips what it cannot read, so the
 * round trip is what proves the text WAS those bytes.
 */
function bytes(value: unknown, length: number | null): Uint8Array | null {
  if (typeof value !== "string" || value === "") return null;
  const decoded = fromBase64(value);
  if (decoded.length === 0 || toBase64(decoded) !== value) return null;
  if (length !== null && decoded.length !== length) return null;
  return decoded;
}
