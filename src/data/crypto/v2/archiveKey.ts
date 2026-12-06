/**
 * Archive keys: one key per public group, and the past stays open.
 *
 * THE OPPOSITE BARGAIN FROM A SENDER KEY, ON PURPOSE
 *
 * A sender key ratchets, so the key that opened a message is gone the moment it
 * is used and a member who joins tomorrow cannot read today. That is forward
 * secrecy, and it is what a private group promises.
 *
 * A public group promises the opposite: anyone an admin approves can read
 * everything, including what was said before they arrived. That requires a key
 * that opens the past and travels to whoever joins next. The two are
 * contradictory predicates over the same messages — not a gap in an
 * implementation — so a conversation is one or the other from birth
 * (`conversations.crypto_model`, migration 0050), and this module is the second.
 *
 * What is given up is stated plainly and carried to the screen: a member's
 * compromised device exposes every archive key that device holds, permanently.
 * What is NOT given up is authenticity (see below) or the server's exclusion.
 *
 * A KEY IS NAMED BY ITS OWN HASH
 *
 * `key_id = SHA-256(label ∥ key)`, so the name is a commitment to the bytes and
 * a receiver verifies it before use. AnChat v1 named keys with a server-assigned
 * version, and the server discarded the client's id and re-bound shares to
 * whatever it considered active — members held a key filed
 * under a version it was not. Content addressing does not fix that bug; it makes
 * it unstateable.
 *
 * It also removes the need for anyone to agree on a counter. Two members who
 * mint at the same moment produce two different ids, both valid, both fetchable
 * — no election, no fork, no admin who must be online for the group to move on.
 *
 * A SHARED KEY AUTHENTICATES NOBODY, SO EVERY MESSAGE IS SIGNED
 *
 * The same fact that makes a group readable makes it forgeable: any member
 * holding the key can produce a ciphertext that opens perfectly and claim
 * anyone wrote it. In a 5,000-member group that is 5,000 people who can put
 * words in each other's mouths. Authenticity comes from the signature and never
 * from the fact that the body opened.
 *
 * SIGNED BY THE ACCOUNT, NOT BY THE DEVICE, AND THE REASON IS WHAT THE CLAIM IS
 *
 * A sender key carries its own signing key, distributed with it, so a group
 * message can be attributed to one DEVICE. An archive key is shared by
 * everyone, so it can carry no such thing — the signing key has to be one the
 * reader already holds.
 *
 * The account identity key is exactly that: pinned locally per peer, bound
 * into the membership chain that says who is in the group, and the value a
 * safety number verifies. It is also the claim the screen actually makes —
 * "Alice wrote this", not "this phone of Alice's did". Reaching for a
 * per-device key instead would need a local table of every member's device
 * credentials that does not exist, fetched over the network at read time,
 * inside the one path that must not touch it.
 *
 * The sending device id still travels and is still BOUND into the message key
 * and the signature. It is not trusted as identity; it is there so two devices
 * of one member never derive the same key, and so a diagnosis can name which
 * one wrote a message.
 *
 * THE CONTEXT IS DERIVED THROUGH, NOT CHECKED
 *
 * As for group messages: the per-message key is derived from the archive key THROUGH the
 * context, so a ciphertext relabelled with another group, another key id or
 * another sender has no key at all rather than failing a comparison some future
 * branch could skip.
 *
 * WHAT THIS FILE DOES NOT DO
 *
 * It does not store keys, decide who may receive one, wrap one for a recipient,
 * or choose when to mint. Those need membership, sessions and the network;
 * keeping them out is what leaves this testable as pure crypto.
 */

import { verifyEd25519Strict } from "./ed25519Strict";

import { toHex } from "../utils/encoding";
import { CURRENT_SUITE, requireKnownSuite } from "./cipherSuite";
import {
  ed25519SignDetached,
  hkdfSha256,
  secretboxOpenOrNull,
  secretboxSeal,
  sha256,
} from "@/data/crypto/core";

const enc = new TextEncoder();

/**
 * Domain labels. Changing one is a new, incompatible archive format. The
 * context and message-key labels are v2: the
 * cipher suite is a framed part of the context. The key id is a hash of the key
 * alone and does not move.
 */
const KEY_ID_LABEL = "anchat-archive-key-id-v1";
const CONTEXT_LABEL = "anchat-archive-msg-v2";
const MESSAGE_KEY_INFO = "anchat-archive-mk-v2";

export const ARCHIVE_KEY_BYTES = 32;
export const ARCHIVE_KEY_ID_BYTES = 32;
const NONCE_BYTES = 24;

export class ArchiveKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArchiveKeyError";
  }
}

/** A group's archive key. Symmetric, shared by every member, never retired. */
export interface ArchiveKey {
  groupId: string;
  /** SHA-256(label ∥ key) — the name IS a commitment to the bytes. */
  keyId: Uint8Array;
  key: Uint8Array;
}

/** What a message is bound to, and what the receiver needs to find its key. */
interface ArchiveContext {
  /** In the key derivation and the signature: another suite is another key and another signature. */
  suite: number;
  groupId: string;
  keyId: Uint8Array;
  senderUserId: string;
  senderDeviceId: string;
}

export interface ArchiveMessage {
  context: ArchiveContext;
  /** Per-message, random. XSalsa20's 24 bytes are sized for exactly this. */
  nonce: Uint8Array;
  ciphertext: Uint8Array;
  signature: Uint8Array;
}

function requireBytes(what: string, value: Uint8Array, length: number): void {
  if (!(value instanceof Uint8Array) || value.length !== length) {
    throw new ArchiveKeyError(`${what} must be ${length} bytes`);
  }
}

function requireText(what: string, value: string): void {
  if (typeof value !== "string" || value === "") {
    throw new ArchiveKeyError(`${what} must be a non-empty string`);
  }
}

/** The id a given key must be filed under. Anyone holding the key can check. */
export function archiveKeyId(key: Uint8Array): Uint8Array {
  requireBytes("archive key", key, ARCHIVE_KEY_BYTES);
  const material = new Uint8Array(KEY_ID_LABEL.length + key.length);
  material.set(enc.encode(KEY_ID_LABEL), 0);
  material.set(key, KEY_ID_LABEL.length);
  return sha256(material);
}

/**
 * A fresh archive key.
 *
 * Randomness is passed in rather than drawn here, so every key this app mints
 * comes from the one generator behind the boot-time health check, and a test
 * can produce a key it can predict.
 */
export function mintArchiveKey(params: { groupId: string; key: Uint8Array }): ArchiveKey {
  requireText("group id", params.groupId);
  requireBytes("archive key", params.key, ARCHIVE_KEY_BYTES);
  return { groupId: params.groupId, keyId: archiveKeyId(params.key), key: params.key };
}

/**
 * Accept a key someone handed us, only if it is the key it claims to be.
 *
 * The check is the whole reason the id is a hash. A server that substitutes a
 * key it chose — the v1 failure — hands over bytes whose hash is not the id the
 * message names, and there is nothing it can do about that without the
 * preimage.
 */
export function openHandedArchiveKey(params: {
  groupId: string;
  keyId: Uint8Array;
  key: Uint8Array;
}): ArchiveKey {
  requireText("group id", params.groupId);
  requireBytes("archive key id", params.keyId, ARCHIVE_KEY_ID_BYTES);
  requireBytes("archive key", params.key, ARCHIVE_KEY_BYTES);
  const actual = archiveKeyId(params.key);
  if (!sameBytes(actual, params.keyId)) {
    throw new ArchiveKeyError(
      `archive key does not match the id it was handed under ` +
        `(claimed ${toHex(params.keyId).slice(0, 16)}, is ${toHex(actual).slice(0, 16)})`,
    );
  }
  return { groupId: params.groupId, keyId: params.keyId, key: params.key };
}

/**
 * The bytes every archive message is bound to.
 *
 * Length-framed, like every other transcript in v2: without it
 * `group="a" sender="bc"` and `group="ab" sender="c"` bind identically, and a
 * binding two different contexts can produce is not a binding.
 */
function archiveContextBytes(context: ArchiveContext): Uint8Array {
  requireText("group id", context.groupId);
  requireBytes("archive key id", context.keyId, ARCHIVE_KEY_ID_BYTES);
  requireText("sender user id", context.senderUserId);
  requireText("sender device id", context.senderDeviceId);

  const parts = [
    enc.encode(CONTEXT_LABEL),
    enc.encode(String(requireKnownSuite(context.suite, "archive context"))),
    enc.encode(context.groupId),
    context.keyId,
    enc.encode(context.senderUserId),
    enc.encode(context.senderDeviceId),
  ];
  let length = 0;
  for (const p of parts) length += 4 + p.length;

  const out = new Uint8Array(length);
  let offset = 0;
  for (const p of parts) {
    writeU32(out, offset, p.length);
    out.set(p, offset + 4);
    offset += 4 + p.length;
  }
  return out;
}

function writeU32(target: Uint8Array, offset: number, value: number): void {
  target[offset] = (value >>> 24) & 0xff;
  target[offset + 1] = (value >>> 16) & 0xff;
  target[offset + 2] = (value >>> 8) & 0xff;
  target[offset + 3] = value & 0xff;
}

/**
 * The key for one message, derived THROUGH its context.
 *
 * One key per (group, archive key, sender device) rather than per message, with
 * a random nonce per message. That is the intended shape for XSalsa20: 24 bytes
 * of nonce is enough that random values do not collide, which is precisely why
 * the construction has a nonce that wide. Deriving per sender also means one
 * member's ciphertext can never be replayed as another's — there is no key for
 * it under the other name.
 */
function messageAeadKey(key: Uint8Array, context: ArchiveContext): Uint8Array {
  return hkdfSha256(
    key,
    archiveContextBytes(context),
    enc.encode(MESSAGE_KEY_INFO),
    ARCHIVE_KEY_BYTES,
  );
}

/**
 * Encrypt one archive message.
 *
 * Nothing ratchets and nothing is spent: the same key opens this message today
 * and in five years, for everyone who holds it. That is the promise of a public
 * group, and the cost is stated where the user can see it.
 */
export function sealArchiveMessage(params: {
  key: ArchiveKey;
  senderUserId: string;
  senderDeviceId: string;
  plaintext: Uint8Array;
  /** Ed25519 secret key of the sending ACCOUNT (nacl 64-byte secret). */
  signingSecretKey: Uint8Array;
  /** 24 random bytes, injected for the same reason the key is. */
  nonce: Uint8Array;
}): ArchiveMessage {
  requireBytes("archive key", params.key.key, ARCHIVE_KEY_BYTES);
  requireBytes("nonce", params.nonce, NONCE_BYTES);
  requireBytes("signing secret key", params.signingSecretKey, 64);

  const context: ArchiveContext = {
    suite: CURRENT_SUITE.id,
    groupId: params.key.groupId,
    keyId: params.key.keyId,
    senderUserId: params.senderUserId,
    senderDeviceId: params.senderDeviceId,
  };
  const aeadKey = messageAeadKey(params.key.key, context);
  const ciphertext = secretboxSeal(aeadKey, params.nonce, params.plaintext);

  // Over the context AND the nonce AND the ciphertext. Leaving the nonce out
  // would let a member re-send someone else's ciphertext under a nonce of their
  // choosing with the original signature still attached.
  const signature = ed25519SignDetached(
    concat(archiveContextBytes(context), params.nonce, ciphertext),
    params.signingSecretKey,
  );

  return { context, nonce: params.nonce, ciphertext, signature };
}

type ArchiveOpenResult =
  | { ok: true; plaintext: Uint8Array }
  /** The message names a different group or key than the one supplied. */
  | { ok: false; reason: "wrong-key" }
  /** The signature does not verify: this is not who it says it is. */
  | { ok: false; reason: "bad-signature" }
  /** Signature good, body did not open — truncated or corrupted in transit. */
  | { ok: false; reason: "bad-body" };

/**
 * Decrypt one archive message.
 *
 * ORDER IS THE POINT, as for pairwise and group messages: identity is established before any
 * plaintext exists. A forged message must not be able to produce bytes a caller
 * might act on before anyone has asked who wrote it.
 */
export function openArchiveMessage(params: {
  key: ArchiveKey;
  message: ArchiveMessage;
  /** Ed25519 public key of the claimed sender's ACCOUNT, pinned locally. */
  signerPublicKey: Uint8Array;
}): ArchiveOpenResult {
  const { key, message } = params;
  requireBytes("signer public key", params.signerPublicKey, 32);

  if (message.context.groupId !== key.groupId) return { ok: false, reason: "wrong-key" };
  if (!sameBytes(message.context.keyId, key.keyId)) return { ok: false, reason: "wrong-key" };

  const signed = concat(archiveContextBytes(message.context), message.nonce, message.ciphertext);
  if (!verifyEd25519Strict(message.signature, signed, params.signerPublicKey)) {
    return { ok: false, reason: "bad-signature" };
  }

  // The SAME derivation the seal used, through the one function that performs
  // it. Two places deriving one key is two places that can drift apart, and the
  // drift would present as a message that will not open for a reason nothing
  // reports.
  const aeadKey = messageAeadKey(key.key, message.context);
  const plaintext = secretboxOpenOrNull(aeadKey, message.nonce, message.ciphertext);
  if (!plaintext) return { ok: false, reason: "bad-body" };
  return { ok: true, plaintext };
}

/** Constant-time comparison — a key id is compared against attacker input. */
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  let length = 0;
  for (const p of parts) length += p.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}
