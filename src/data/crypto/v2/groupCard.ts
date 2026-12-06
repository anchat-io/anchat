/**
 * A MEMBER'S CARD KEY, SEALED FOR A PUBLIC GROUP.
 *
 * A public group's members are entitled to each other's card (name, handle,
 * avatar). The card itself is the profile's `card` blob, which the server already
 * serves to every co-member; what a newcomer lacks is the 32-byte card key. A key
 * that travels only device to device arrives when its owner's phone next runs, so
 * a newcomer draws a placeholder for every member who is not online.
 *
 * So each member seals its card key under the group's ARCHIVE key — the key every
 * member holds and a newcomer is handed at admission — and leaves it on the
 * server. This file is that sealed object and nothing else: it stores no key,
 * decides nobody's audience, and touches no network.
 *
 * THE KEY, NOT THE PROFILE. Sealing the profile here would be a second copy of it
 * per group, rewritten in every group at every rename. The key changes only when
 * the profile key rotates, and the reader ends where a grant ends: one key in the
 * device's own store, one profile read with every check it already has.
 *
 * A SHARED KEY AUTHENTICATES NOBODY, SO THE OBJECT IS SIGNED BY THE ACCOUNT. Any
 * member holds the archive key. Unsigned, one of them could file a "card key" for
 * someone else at an epoch far ahead; the reader keeps the highest epoch it was
 * given, so it would ignore every real key of that person below it, for good. The
 * signer is the account, as for an archive message: the key the reader pinned and
 * the group's membership chain is bound to.
 *
 * THE CONTEXT IS DERIVED THROUGH, AND SIGNED. The sealing key is derived from the
 * archive key through the group, the archive key's id and the owner, so an object
 * moved to another group, key or owner has no key at all; and the signed bytes
 * name all three again with the device, the epoch and the card key.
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
import { PROFILE_KEY_BYTES, assertEpoch } from "./profileKeys";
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
const LABEL = "anchat-group-card-v1";
const WRAP_INFO = "anchat-group-card-wrap-v1";

const NONCE_BYTES = 24;
const SIGNATURE_BYTES = 64;
/** The padded plaintext: the signed fields and the signature fit with room for the longest ids. */
export const GROUP_CARD_PADDED_BYTES = 384;
const BOX_OVERHEAD = 16;
/** What the server stores, exactly: suite, nonce, box. */
export const GROUP_CARD_SEALED_BYTES = 1 + NONCE_BYTES + GROUP_CARD_PADDED_BYTES + BOX_OVERHEAD;

export class GroupCardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GroupCardError";
  }
}

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

function requireBytes(what: string, value: Uint8Array, length: number): void {
  if (!(value instanceof Uint8Array) || value.length !== length) {
    throw new GroupCardError(`${what} must be ${length} bytes`);
  }
}

function requireText(what: string, value: string): void {
  if (typeof value !== "string" || value === "") {
    throw new GroupCardError(`${what} must be a non-empty string`);
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** The sealing key of one owner's card in one group under one archive key. */
function wrapKey(key: ArchiveKey, suite: number, ownerUserId: string): Uint8Array {
  return hkdfSha256(
    key.key,
    canonicalBytes([LABEL, suite, key.groupId, key.keyId, ownerUserId]),
    enc.encode(WRAP_INFO),
    ARCHIVE_KEY_BYTES,
  );
}

/** ISO/IEC 7816-4: one 0x80, then zeros to the fixed length. */
function pad(data: Uint8Array): Uint8Array {
  if (data.length + 1 > GROUP_CARD_PADDED_BYTES) {
    // Refused at the writer, never truncated: ids this long are not ids of this app.
    throw new GroupCardError("the card does not fit its fixed size");
  }
  const out = new Uint8Array(GROUP_CARD_PADDED_BYTES);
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

export interface GroupCardInput {
  /** The group's archive key the card is sealed under: `groupId` is the GROUP, never a room. */
  archiveKey: ArchiveKey;
  ownerUserId: string;
  ownerDeviceId: string;
  /** The profile epoch whose card key this is. */
  epoch: number;
  /** `K_card(epoch)` — the derived key, never the profile root. */
  cardKey: Uint8Array;
  /** Ed25519 secret of the owner's ACCOUNT (64 bytes). The caller zeroes it. */
  signingSecretKey: Uint8Array;
  /** 24 random bytes from the health-checked generator. */
  nonce: Uint8Array;
}

/** Seal one member's card key for its group. Always `GROUP_CARD_SEALED_BYTES` long. */
export function sealGroupCard(input: GroupCardInput): Uint8Array {
  const { archiveKey } = input;
  requireText("group id", archiveKey.groupId);
  requireBytes("archive key", archiveKey.key, ARCHIVE_KEY_BYTES);
  requireBytes("archive key id", archiveKey.keyId, ARCHIVE_KEY_ID_BYTES);
  if (!sameBytes(archiveKeyId(archiveKey.key), archiveKey.keyId)) {
    throw new GroupCardError("the archive key is not the key its id names");
  }
  requireText("owner user id", input.ownerUserId);
  requireText("owner device id", input.ownerDeviceId);
  assertEpoch(input.epoch, "group card");
  requireBytes("card key", input.cardKey, PROFILE_KEY_BYTES);
  requireBytes("signing secret key", input.signingSecretKey, 64);
  requireBytes("nonce", input.nonce, NONCE_BYTES);

  const suite = CURRENT_SUITE.id;
  const signed = canonicalBytes([
    LABEL,
    suite,
    archiveKey.groupId,
    archiveKey.keyId,
    input.ownerUserId,
    input.ownerDeviceId,
    input.epoch,
    input.cardKey,
  ]);
  const signature = ed25519SignDetached(signed, input.signingSecretKey);
  const body = new Uint8Array(signed.length + SIGNATURE_BYTES);
  body.set(signed, 0);
  body.set(signature, signed.length);

  const box = secretboxSeal(wrapKey(archiveKey, suite, input.ownerUserId), input.nonce, pad(body));
  const out = new Uint8Array(GROUP_CARD_SEALED_BYTES);
  out[0] = suiteByte(suite);
  out.set(input.nonce, 1);
  out.set(box, 1 + NONCE_BYTES);
  return out;
}

export type GroupCardOpenResult =
  | { ok: true; epoch: number; cardKey: Uint8Array; ownerDeviceId: string }
  /** Not the fixed size, or its fields are not a card's. */
  | { ok: false; reason: "malformed" }
  /** Sealed under a suite this build cannot read. */
  | { ok: false; reason: "unsupported-suite" }
  /** Did not open under this archive key for this group and owner. */
  | { ok: false; reason: "bad-body" }
  /** Opened, and names another group, archive key or owner than the row it was served as. */
  | { ok: false; reason: "mismatch" }
  /** The owner's account did not sign it. */
  | { ok: false; reason: "bad-signature" };

/**
 * Open a card served for `ownerUserId` in the group of `archiveKey`.
 *
 * Every check is fail-closed and nothing is returned before the signature holds:
 * the caller stores what this returns, and a key stored for the wrong person is a
 * name that never appears again.
 */
export function openGroupCard(input: {
  archiveKey: ArchiveKey;
  /** Whose row the server served it as. */
  ownerUserId: string;
  sealed: Uint8Array;
  /** Ed25519 public key of the owner's ACCOUNT, pinned on this device. */
  signerPublicKey: Uint8Array;
}): GroupCardOpenResult {
  const { archiveKey, sealed } = input;
  requireBytes("archive key", archiveKey.key, ARCHIVE_KEY_BYTES);
  requireBytes("archive key id", archiveKey.keyId, ARCHIVE_KEY_ID_BYTES);
  requireBytes("signer public key", input.signerPublicKey, 32);
  if (!(sealed instanceof Uint8Array) || sealed.length !== GROUP_CARD_SEALED_BYTES) {
    return { ok: false, reason: "malformed" };
  }
  let suite: number;
  try {
    suite = requireKnownSuite(sealed[0], "group card");
  } catch (err) {
    // A suite this build does not read is a fact about the build; anything else in
    // that byte is not a card.
    return err instanceof UnsupportedSuiteError || err instanceof SuiteScopeError
      ? { ok: false, reason: "unsupported-suite" }
      : { ok: false, reason: "malformed" };
  }
  const nonce = sealed.slice(1, 1 + NONCE_BYTES);
  const padded = secretboxOpenOrNull(
    wrapKey(archiveKey, suite, input.ownerUserId),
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
  let groupId: string;
  let ownerUserId: string;
  let ownerDeviceId: string;
  let epoch: number;
  try {
    frames = parseCanonical(signed);
    if (frames.length !== 8) return { ok: false, reason: "malformed" };
    label = dec.decode(frames[0]);
    innerSuite = decimal(dec.decode(frames[1]));
    groupId = dec.decode(frames[2]);
    ownerUserId = dec.decode(frames[4]);
    ownerDeviceId = dec.decode(frames[5]);
    epoch = decimal(dec.decode(frames[6]));
    assertEpoch(epoch, "group card");
  } catch {
    return { ok: false, reason: "malformed" };
  }
  const keyId = frames[3];
  const cardKey = frames[7];
  if (label !== LABEL || cardKey.length !== PROFILE_KEY_BYTES || ownerDeviceId === "") {
    return { ok: false, reason: "malformed" };
  }
  // The same facts the sealing key was derived through, compared as well: a
  // derivation a later change loosened must not be the only thing that binds them.
  if (
    innerSuite !== suite ||
    groupId !== archiveKey.groupId ||
    !sameBytes(keyId, archiveKey.keyId) ||
    ownerUserId !== input.ownerUserId
  ) {
    return { ok: false, reason: "mismatch" };
  }
  if (!verifyEd25519Strict(signature, signed, input.signerPublicKey)) {
    return { ok: false, reason: "bad-signature" };
  }
  return { ok: true, epoch, cardKey, ownerDeviceId };
}

function decimal(text: string): number {
  if (!/^(0|[1-9][0-9]*)$/.test(text)) throw new GroupCardError("not a decimal integer");
  const n = Number(text);
  if (!Number.isSafeInteger(n)) throw new GroupCardError("out of range");
  return n;
}
