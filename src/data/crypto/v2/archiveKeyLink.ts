/**
 * AN OLDER ARCHIVE KEY, SEALED UNDER A NEWER ONE.
 *
 * A public group's archive key is replaced when a member is removed, so the member
 * who left reads nothing written after. The keys before it stay needed: they open
 * the history, and every member is entitled to all of it. A newcomer is handed the
 * newest key only, and an older one reached it only when another member's device
 * answered an ask — so after a removal, history stayed shut until somebody else's
 * phone ran.
 *
 * So a member that holds a newer key and an older key of one conversation leaves a
 * LINK on the server: the older key sealed under the newer one. Whoever holds the
 * newest key walks back, link by link, with nobody online. This file is that sealed
 * object and nothing else: it stores no key, decides which pairs are linked for
 * nobody, and touches no network.
 *
 * BACKWARDS ONLY, AND THIS FILE CANNOT KNOW WHICH WAY THAT IS. A removed member
 * holds the older keys. A link sealed under an older key that carries a newer one
 * hands it every key minted since it left. Which of two keys is the newer is a
 * fact of the group's membership chain, so the caller decides it; what this file
 * guarantees is that a link opens only for a holder of the key it was sealed
 * under, and for nobody else.
 *
 * THE KEY INSIDE IS CHECKED AGAINST ITS NAME. A key id is the hash of the key, so
 * the reader recomputes it: a link can carry only the key the row says it carries,
 * whoever wrote it.
 *
 * SIGNED BY THE ACCOUNT ALL THE SAME. The hash already rules out a wrong key, so
 * the signature is not what makes the key right. It is what makes the WRITER a
 * member: every holder of the newer key can seal under it, and so can someone who
 * left the group since but kept it. A reader that accepts only links signed by an
 * account its verified chain names takes nothing from anyone else, and a later
 * rule about who may link can be held against a name.
 *
 * THE CONTEXT IS DERIVED THROUGH, AND SIGNED. The sealing key is derived from the
 * newer key through the conversation and both key ids, so a link moved to another
 * conversation or filed under another pair has no key at all; and the signed bytes
 * name all three again with the signer, its device and the older key.
 *
 * ONE SIZE. Padded to a fixed length before sealing: a row's length says nothing.
 */
import { canonicalBytes, parseCanonical } from "./canonical";
import {
  CURRENT_SUITE,
  SuiteScopeError,
  UnsupportedSuiteError,
  requireKnownSuite,
  suiteByte,
} from "./cipherSuite";
import { verifyEd25519Strict } from "./ed25519Strict";
import {
  ARCHIVE_KEY_BYTES,
  ARCHIVE_KEY_ID_BYTES,
  archiveKeyId,
  type ArchiveKey,
} from "./archiveKey";
import {
  ed25519SignDetached,
  hkdfSha256,
  secretboxOpenOrNull,
  secretboxSeal,
} from "@/data/crypto/core";

/** Changing either is a new, incompatible object. */
const LABEL = "anchat-archive-key-link-v1";
const WRAP_INFO = "anchat-archive-key-link-wrap-v1";

const NONCE_BYTES = 24;
const SIGNATURE_BYTES = 64;
/** The padded plaintext: the signed fields and the signature fit with room for the longest ids. */
export const ARCHIVE_KEY_LINK_PADDED_BYTES = 448;
const BOX_OVERHEAD = 16;
/** What the server stores, exactly: suite, nonce, box. */
export const ARCHIVE_KEY_LINK_SEALED_BYTES =
  1 + NONCE_BYTES + ARCHIVE_KEY_LINK_PADDED_BYTES + BOX_OVERHEAD;

export class ArchiveKeyLinkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArchiveKeyLinkError";
  }
}

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

function requireBytes(what: string, value: Uint8Array, length: number): void {
  if (!(value instanceof Uint8Array) || value.length !== length) {
    throw new ArchiveKeyLinkError(`${what} must be ${length} bytes`);
  }
}

function requireText(what: string, value: string): void {
  if (typeof value !== "string" || value === "") {
    throw new ArchiveKeyLinkError(`${what} must be a non-empty string`);
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** The sealing key of one link: the newer key, through the conversation and both key ids. */
function wrapKey(
  conversationId: string,
  newer: ArchiveKey,
  suite: number,
  prevKeyId: Uint8Array,
): Uint8Array {
  return hkdfSha256(
    newer.key,
    canonicalBytes([LABEL, suite, conversationId, newer.keyId, prevKeyId]),
    enc.encode(WRAP_INFO),
    ARCHIVE_KEY_BYTES,
  );
}

/** ISO/IEC 7816-4: one 0x80, then zeros to the fixed length. */
function pad(data: Uint8Array): Uint8Array {
  if (data.length + 1 > ARCHIVE_KEY_LINK_PADDED_BYTES) {
    // Refused at the writer, never truncated: ids this long are not ids of this app.
    throw new ArchiveKeyLinkError("the link does not fit its fixed size");
  }
  const out = new Uint8Array(ARCHIVE_KEY_LINK_PADDED_BYTES);
  out.set(data, 0);
  out[data.length] = 0x80;
  return out;
}

function unpad(padded: Uint8Array): Uint8Array | null {
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0x00) end--;
  if (end < 0 || padded[end] !== 0x80) return null;
  return padded.slice(0, end);
}

/** A key that is the key its id names, or the writer refuses. */
function requireOwnName(what: string, key: ArchiveKey): void {
  requireBytes(`${what} archive key`, key.key, ARCHIVE_KEY_BYTES);
  requireBytes(`${what} archive key id`, key.keyId, ARCHIVE_KEY_ID_BYTES);
  if (!sameBytes(archiveKeyId(key.key), key.keyId)) {
    throw new ArchiveKeyLinkError(`the ${what} archive key is not the key its id names`);
  }
}

export interface ArchiveKeyLinkInput {
  /** The conversation both keys are of: a group, or one of its rooms. */
  conversationId: string;
  /** The key the link is sealed under. The CALLER holds that it is the newer of the two. */
  newer: ArchiveKey;
  /** The key inside. */
  older: ArchiveKey;
  signerUserId: string;
  signerDeviceId: string;
  /** Ed25519 secret of the signer's ACCOUNT (64 bytes). The caller zeroes it. */
  signingSecretKey: Uint8Array;
  /** 24 random bytes from the health-checked generator. */
  nonce: Uint8Array;
}

/** Seal `older` under `newer`. Always `ARCHIVE_KEY_LINK_SEALED_BYTES` long. */
export function sealArchiveKeyLink(input: ArchiveKeyLinkInput): Uint8Array {
  const { conversationId, newer, older } = input;
  requireText("conversation id", conversationId);
  requireOwnName("newer", newer);
  requireOwnName("older", older);
  // A key sealed under itself tells its holder nothing and is a row for ever.
  if (sameBytes(newer.keyId, older.keyId)) {
    throw new ArchiveKeyLinkError("a link joins two different keys");
  }
  requireText("signer user id", input.signerUserId);
  requireText("signer device id", input.signerDeviceId);
  requireBytes("signing secret key", input.signingSecretKey, 64);
  requireBytes("nonce", input.nonce, NONCE_BYTES);

  const suite = CURRENT_SUITE.id;
  const signed = canonicalBytes([
    LABEL,
    suite,
    conversationId,
    newer.keyId,
    older.keyId,
    input.signerUserId,
    input.signerDeviceId,
    older.key,
  ]);
  const signature = ed25519SignDetached(signed, input.signingSecretKey);
  const body = new Uint8Array(signed.length + SIGNATURE_BYTES);
  body.set(signed, 0);
  body.set(signature, signed.length);

  const box = secretboxSeal(
    wrapKey(conversationId, newer, suite, older.keyId),
    input.nonce,
    pad(body),
  );
  const out = new Uint8Array(ARCHIVE_KEY_LINK_SEALED_BYTES);
  out[0] = suiteByte(suite);
  out.set(input.nonce, 1);
  out.set(box, 1 + NONCE_BYTES);
  return out;
}

export type ArchiveKeyLinkOpenResult =
  | { ok: true; older: ArchiveKey; signerUserId: string }
  /** Not the fixed size, or its fields are not a link's. */
  | { ok: false; reason: "malformed" }
  /** Sealed under a suite this build cannot read. */
  | { ok: false; reason: "unsupported-suite" }
  /** Did not open under this newer key for this conversation and this pair. */
  | { ok: false; reason: "bad-body" }
  /** Opened, and names another conversation or pair than the row it was served as. */
  | { ok: false; reason: "mismatch" }
  /** The key inside is not the key the row says it carries. */
  | { ok: false; reason: "wrong-key" }
  /** No account key is known here for the account it says signed it. */
  | { ok: false; reason: "unknown-signer" }
  /** None of that account's known keys signed it. */
  | { ok: false; reason: "bad-signature" };

/**
 * Open a link served for (`newer`, `prevKeyId`) in a conversation.
 *
 * Every check is fail-closed and nothing is returned before the last one holds:
 * the caller stores what this returns as a key of the conversation.
 */
export function openArchiveKeyLink(input: {
  conversationId: string;
  /** The held key the row was served under. */
  newer: ArchiveKey;
  /** The id of the key the row says is inside. */
  prevKeyId: Uint8Array;
  sealed: Uint8Array;
  /**
   * Every Ed25519 public key the reader accepts for an ACCOUNT, by its user id —
   * none for an account it does not accept links from. More than one when the
   * account's key changed while it was a member: the link may predate the change.
   */
  signerKeysOf: (userId: string) => Uint8Array[];
}): ArchiveKeyLinkOpenResult {
  const { conversationId, newer, prevKeyId, sealed } = input;
  requireText("conversation id", conversationId);
  requireBytes("archive key", newer.key, ARCHIVE_KEY_BYTES);
  requireBytes("archive key id", newer.keyId, ARCHIVE_KEY_ID_BYTES);
  requireBytes("previous archive key id", prevKeyId, ARCHIVE_KEY_ID_BYTES);
  if (!(sealed instanceof Uint8Array) || sealed.length !== ARCHIVE_KEY_LINK_SEALED_BYTES) {
    return { ok: false, reason: "malformed" };
  }
  let suite: number;
  try {
    suite = requireKnownSuite(sealed[0], "archive key link");
  } catch (err) {
    // A suite this build does not read is a fact about the build; anything else in
    // that byte is not a link.
    return err instanceof UnsupportedSuiteError || err instanceof SuiteScopeError
      ? { ok: false, reason: "unsupported-suite" }
      : { ok: false, reason: "malformed" };
  }
  const nonce = sealed.slice(1, 1 + NONCE_BYTES);
  const padded = secretboxOpenOrNull(
    wrapKey(conversationId, newer, suite, prevKeyId),
    nonce,
    sealed.slice(1 + NONCE_BYTES),
  );
  if (!padded) return { ok: false, reason: "bad-body" };
  const body = unpad(padded);
  if (!body || body.length <= SIGNATURE_BYTES) return { ok: false, reason: "malformed" };
  const signed = body.slice(0, body.length - SIGNATURE_BYTES);
  const signature = body.slice(body.length - SIGNATURE_BYTES);

  let frames: Uint8Array[];
  let label: string;
  let innerSuite: number;
  let innerConversation: string;
  let signerUserId: string;
  let signerDeviceId: string;
  try {
    frames = parseCanonical(signed);
    if (frames.length !== 8) return { ok: false, reason: "malformed" };
    label = dec.decode(frames[0]);
    innerSuite = decimal(dec.decode(frames[1]));
    innerConversation = dec.decode(frames[2]);
    signerUserId = dec.decode(frames[5]);
    signerDeviceId = dec.decode(frames[6]);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  const innerNewerId = frames[3];
  const innerPrevId = frames[4];
  const olderKey = frames[7];
  if (
    label !== LABEL ||
    olderKey.length !== ARCHIVE_KEY_BYTES ||
    signerUserId === "" ||
    signerDeviceId === ""
  ) {
    return { ok: false, reason: "malformed" };
  }
  // The same facts the sealing key was derived through, compared as well: a
  // derivation a later change loosened must not be the only thing that binds them.
  if (
    innerSuite !== suite ||
    innerConversation !== conversationId ||
    !sameBytes(innerNewerId, newer.keyId) ||
    !sameBytes(innerPrevId, prevKeyId)
  ) {
    return { ok: false, reason: "mismatch" };
  }
  // The name is the hash: whatever was sealed, only the key the row names passes.
  if (!sameBytes(archiveKeyId(olderKey), prevKeyId)) return { ok: false, reason: "wrong-key" };
  const signerKeys = input.signerKeysOf(signerUserId);
  if (signerKeys.length === 0) return { ok: false, reason: "unknown-signer" };
  if (!signerKeys.some(key => key.length === 32 && verifyEd25519Strict(signature, signed, key))) {
    return { ok: false, reason: "bad-signature" };
  }
  return {
    ok: true,
    older: { groupId: conversationId, keyId: prevKeyId, key: olderKey },
    signerUserId,
  };
}

function decimal(text: string): number {
  if (!/^(0|[1-9][0-9]*)$/.test(text)) throw new ArchiveKeyLinkError("not a decimal integer");
  const n = Number(text);
  if (!Number.isSafeInteger(n)) throw new ArchiveKeyLinkError("out of range");
  return n;
}
