/**
 * Sender keys: one chain per (member, device) in a group.
 *
 * A group message is encrypted ONCE and read by everyone, so the key that
 * opens it is held by every recipient. That single fact drives the whole
 * design and separates this from the pairwise ratchet:
 *
 *   A SHARED KEY CANNOT AUTHENTICATE ITS SENDER. Any member holding the chain
 *   could mint a message that decrypts perfectly and claim anyone wrote it.
 *   The AEAD proves the message came from someone who knows the chain — which
 *   in a group is everybody. So each chain carries a SIGNING key as well, and
 *   authenticity comes from the signature, never from the fact that it opened.
 *
 * THE CONTEXT IS BOUND, NOT ANNOUNCED
 *
 * The protocol requires every ciphertext bound to
 * `"anchat-group-msg-v3" ∥ suite ∥ group_id ∥ epoch ∥ sender_user_id ∥ sender_device_id ∥ N`.
 * Binding here means two things at once, and both are load-bearing:
 *
 *   - The message key is DERIVED through that context, so a ciphertext lifted
 *     into another group, another epoch or another claimed sender does not
 *     merely fail a check — there is no key that opens it. This closes the
 *     cross-group replay: a signature covering only the body would
 *     verify verbatim in a second group sharing the sender's state.
 *   - The signature covers the same context, so a member cannot re-label
 *     someone else's ciphertext as its own or its own as someone else's.
 *
 * WHAT THIS FILE DOES NOT DO
 *
 * It does not distribute keys (that rides the pairwise ratchet), it
 * does not decide when to rotate (`senderKeyRotation.ts` does), and it
 * does not verify that a distributor is who it claims (that check belongs
 * where the pairwise session's authenticated identity is
 * known). Keeping those out is what makes this testable as pure crypto.
 */

import { verifyEd25519Strict } from "./ed25519Strict";

import { CURRENT_SUITE, requireKnownSuite } from "./cipherSuite";
import { MAX_SKIP_JUMP, MAX_SKIP_STORED, isSkippedKeyExpired } from "./skippedKeys";
import {
  ed25519KeyPairFromSeed,
  ed25519SignDetached,
  hkdfSha256,
  hmacSha256,
  secretboxOpenOrNull,
  secretboxSeal,
} from "@/data/crypto/core";

const enc = new TextEncoder();

/**
 * The group message's context label. Any change here is a new, incompatible group format.
 * v3: the cipher suite is a framed part of the
 * context, so it is inside the key derivation AND the signature.
 */
const CONTEXT_LABEL = "anchat-group-msg-v3";
/** Chain step and message key get different labels off the same chain key. */
const CHAIN_STEP = new Uint8Array([0x02]);
const MESSAGE_KEY = new Uint8Array([0x01]);
const MESSAGE_KEY_INFO = "anchat-group-mk-v3";

const KEY_BYTES = 32;
const NONCE_BYTES = 24;

class SenderKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SenderKeyError";
  }
}

/** Who sent a message, and under which chain — every field is bound in. */
export interface SenderContext {
  /** Bound into the key and the signature: a message cannot be re-read under another suite. */
  suite: number;
  groupId: string;
  epoch: number;
  senderUserId: string;
  senderDeviceId: string;
  messageNumber: number;
}

/** Our own chain: we can send from it, so we hold the signing seed. */
export interface OwnSenderKey {
  groupId: string;
  senderUserId: string;
  senderDeviceId: string;
  epoch: number;
  chainKey: Uint8Array;
  /** Ed25519 seed. The public half travels with the distribution. */
  signingSeed: Uint8Array;
  messageNumber: number;
  /**
   * The group state this key was minted for.
   *
   * Not decoration: `encryptGroupMessage` refuses to send when the group has
   * moved past it. That refusal IS the synchronous half of the group-key check — see there.
   */
  groupStateHash: Uint8Array;
  /**
   * When this key was minted, in milliseconds by the SERVER's clock: what periodic rotation measures its age from. Null only for a key
   * written by a build before 4.2, whose age is not known — a different fact
   * from "minted at time zero", which is why it is not a number there.
   */
  mintedAtMs: number | null;
}

/**
 * A fresh chain for a new epoch.
 *
 * Randomness is passed in rather than drawn here, so every key this app mints
 * comes from the one generator that sits behind the boot-time health check and a test can produce a chain it can predict.
 */
export function mintSenderKey(params: {
  groupId: string;
  senderUserId: string;
  senderDeviceId: string;
  epoch: number;
  groupStateHash: Uint8Array;
  chainKey: Uint8Array;
  signingSeed: Uint8Array;
  /** Server time, in ms: the caller reads the server's clock, not the device's. */
  mintedAtMs: number;
}): OwnSenderKey {
  requireKey("chain key", params.chainKey);
  requireKey("signing seed", params.signingSeed);
  if (!Number.isInteger(params.mintedAtMs) || params.mintedAtMs < 0) {
    throw new SenderKeyError(
      `a key's mint time must be whole milliseconds, got ${params.mintedAtMs}`,
    );
  }
  return {
    groupId: params.groupId,
    senderUserId: params.senderUserId,
    senderDeviceId: params.senderDeviceId,
    epoch: params.epoch,
    chainKey: params.chainKey,
    signingSeed: params.signingSeed,
    // A new epoch is a new chain, and a chain starts at zero. Carrying the old
    // counter over would leave the first message of the new epoch bound to a
    // number the recipient's fresh chain will never reach.
    messageNumber: 0,
    groupStateHash: params.groupStateHash,
    mintedAtMs: params.mintedAtMs,
  };
}

/** A peer's chain: we can only read from it, so we hold the public half. */
export interface PeerSenderKey {
  groupId: string;
  senderUserId: string;
  senderDeviceId: string;
  epoch: number;
  chainKey: Uint8Array;
  signingPublicKey: Uint8Array;
  messageNumber: number;
  /**
   * Keys for messages the chain walked past without opening — a group message applied before an earlier one from the same
   * sender. Bounded by count and age exactly like the pairwise buffer, because
   * every one is an unused key on disk.
   */
  skipped: readonly SkippedGroupKey[];
}

/** One message key the chain passed without using. */
export interface SkippedGroupKey {
  messageNumber: number;
  messageKey: Uint8Array;
  storedAtMs: number;
}

export interface GroupMessage {
  /** Cleartext by necessity: the receiver needs it to find the chain and key. */
  context: SenderContext;
  ciphertext: Uint8Array;
  signature: Uint8Array;
}

/**
 * The bytes every message is bound to.
 *
 * Length-framed, like every other transcript in v2: without it
 * `group="a" sender="bc"` and `group="ab" sender="c"` bind identically, and a
 * binding that two different contexts can produce is not a binding.
 */
export function senderContextBytes(context: SenderContext): Uint8Array {
  const parts = [
    enc.encode(CONTEXT_LABEL),
    enc.encode(String(requireKnownSuite(context.suite, "sender key context"))),
    enc.encode(context.groupId),
    enc.encode(context.senderUserId),
    enc.encode(context.senderDeviceId),
  ];
  const numbers = new Uint8Array(8);
  writeU32(numbers, 0, context.epoch);
  writeU32(numbers, 4, context.messageNumber);

  let length = numbers.length;
  for (const p of parts) length += 4 + p.length;

  const out = new Uint8Array(length);
  let offset = 0;
  for (const p of parts) {
    writeU32(out, offset, p.length);
    out.set(p, offset + 4);
    offset += 4 + p.length;
  }
  out.set(numbers, offset);
  return out;
}

function writeU32(target: Uint8Array, offset: number, value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new SenderKeyError(`${value} is not a u32`);
  }
  target[offset] = (value >>> 24) & 0xff;
  target[offset + 1] = (value >>> 16) & 0xff;
  target[offset + 2] = (value >>> 8) & 0xff;
  target[offset + 3] = value & 0xff;
}

/** One symmetric step: a message key, and the chain key that replaces it. */
function stepSenderChain(chainKey: Uint8Array): {
  messageKey: Uint8Array;
  nextChainKey: Uint8Array;
} {
  requireKey("chain key", chainKey);
  return {
    messageKey: hmacSha256(chainKey, MESSAGE_KEY),
    nextChainKey: hmacSha256(chainKey, CHAIN_STEP),
  };
}

/**
 * The key and nonce for one message, derived THROUGH the context.
 *
 * Deriving rather than merely checking is what makes the binding structural:
 * there is no key at all for a ciphertext presented under a different group,
 * epoch or sender, so lifting one somewhere else fails before any comparison
 * a bug could skip.
 */
function messageAead(
  messageKey: Uint8Array,
  context: SenderContext,
): { key: Uint8Array; nonce: Uint8Array } {
  const material = hkdfSha256(
    messageKey,
    senderContextBytes(context),
    enc.encode(MESSAGE_KEY_INFO),
    KEY_BYTES + NONCE_BYTES,
  );
  return { key: material.slice(0, KEY_BYTES), nonce: material.slice(KEY_BYTES) };
}

/**
 * Encrypt one group message and advance our own chain.
 *
 * `currentGroupStateHash` is REQUIRED, and this function refuses rather than
 * warns when it disagrees with the key's.
 *
 * The draft backgrounded the whole rotation, which left a hole with a name:
 * between "member removed" and "every sender minted and distributed a new
 * key", a sender could still emit under the OLD key — which the removed
 * member holds. With offline members that window is hours. The fix is not a
 * faster background job; it is that the STOP is synchronous while only the
 * DISTRIBUTION is backgrounded.
 *
 * So the check lives HERE, inside the only function that can emit, rather
 * than in a caller that could forget it. Sending in a group whose membership
 * moved is blocked until this device has minted its new key — fail-closed, in
 * the one place failing closed is possible.
 */
export function encryptGroupMessage(
  state: OwnSenderKey,
  plaintext: Uint8Array,
  currentGroupStateHash: Uint8Array,
): {
  state: OwnSenderKey;
  message: GroupMessage;
  /**
   * The chain step's message key for THIS message: kept by its
   * author, so a member never handed this position can be given the key to the
   * signed ciphertext it already holds — never the plaintext.
   */
  messageKey: Uint8Array;
} {
  if (!sameHash(state.groupStateHash, currentGroupStateHash)) {
    throw new SenderKeyError(
      `sender key for ${state.groupId} was minted for a group state that has since changed — ` +
        `mint a new key before sending (stop-using-old-key is synchronous)`,
    );
  }

  const context: SenderContext = {
    suite: CURRENT_SUITE.id,
    groupId: state.groupId,
    epoch: state.epoch,
    senderUserId: state.senderUserId,
    senderDeviceId: state.senderDeviceId,
    messageNumber: state.messageNumber,
  };

  const step = stepSenderChain(state.chainKey);
  const aead = messageAead(step.messageKey, context);
  const ciphertext = secretboxSeal(aead.key, aead.nonce, plaintext);

  // Signed over the ciphertext AND the context: a signature covering only the
  // body could be re-labelled with someone else's name.
  const signing = ed25519KeyPairFromSeed(state.signingSeed);
  const signature = ed25519SignDetached(
    concat(senderContextBytes(context), ciphertext),
    signing.secretKey,
  );

  return {
    state: {
      ...state,
      chainKey: step.nextChainKey,
      messageNumber: state.messageNumber + 1,
    },
    message: { context, ciphertext, signature },
    messageKey: step.messageKey,
  };
}

type GroupDecryptResult =
  | { ok: true; state: PeerSenderKey; plaintext: Uint8Array }
  /** The context names a different group, sender or device than this chain. */
  | { ok: false; reason: "wrong-chain" }
  /** Sent under a key that rotation retired. Pull the new one. */
  | { ok: false; reason: "stale-epoch" }
  /** The signature does not verify: this is not who it says it is. */
  | { ok: false; reason: "bad-signature" }
  /** That message number is behind the chain and no key for it was kept: spent. */
  | { ok: false; reason: "replayed" }
  /**
   * A message number further ahead than one decrypt may walk. Refused
   * before a single key is derived: a member claiming message 2³¹ must cost
   * the reader nothing.
   */
  | { ok: false; reason: "too-far" }
  /** The signature verified but the body did not open — state untouched. */
  | { ok: false; reason: "bad-body" };

/**
 * Decrypt one group message.
 *
 * ORDER IS THE POINT. Identity is checked before the chain moves, and the
 * body is opened last: a forged message must not be able to advance a
 * recipient's chain past keys it will then never be able to derive (the
 * post-auth rule, applied to the group chain).
 */
export function decryptGroupMessage(
  state: PeerSenderKey,
  message: GroupMessage,
  nowMs: number,
): GroupDecryptResult {
  const { context } = message;
  if (
    context.groupId !== state.groupId ||
    context.senderUserId !== state.senderUserId ||
    context.senderDeviceId !== state.senderDeviceId
  ) {
    return { ok: false, reason: "wrong-chain" };
  }
  if (context.epoch !== state.epoch) {
    // Older OR newer: an older epoch was retired by a rotation this device has
    // already applied, and a newer one needs a distribution we do not
    // have yet. Neither is openable with the chain in hand.
    return { ok: false, reason: "stale-epoch" };
  }
  const behind = context.messageNumber < state.messageNumber;
  const kept = behind
    ? liveSkipped(state.skipped, nowMs).find(k => k.messageNumber === context.messageNumber)
    : undefined;
  if (behind && !kept) return { ok: false, reason: "replayed" };
  if (!behind && context.messageNumber - state.messageNumber > MAX_SKIP_JUMP) {
    return { ok: false, reason: "too-far" };
  }

  if (
    !verifyEd25519Strict(
      message.signature,
      concat(senderContextBytes(context), message.ciphertext),
      state.signingPublicKey,
    )
  ) {
    return { ok: false, reason: "bad-signature" };
  }

  return kept ? openSkipped(state, message, kept, nowMs) : openAhead(state, message, nowMs);
}

/**
 * Open one message with its message key, handed by its author to a member who
 * was never handed that chain position. The signature is checked
 * first, against the author's signing key, over the context and ciphertext the
 * member already holds: a key can only open the message it was derived for,
 * and only for the author who signed it. No chain state is read or written.
 */
export function openWithMessageKey(
  message: GroupMessage,
  messageKey: Uint8Array,
  signingPublicKey: Uint8Array,
): { ok: true; plaintext: Uint8Array } | { ok: false; reason: "bad-signature" | "bad-body" } {
  if (
    !verifyEd25519Strict(
      message.signature,
      concat(senderContextBytes(message.context), message.ciphertext),
      signingPublicKey,
    )
  ) {
    return { ok: false, reason: "bad-signature" };
  }
  const aead = messageAead(messageKey, message.context);
  const plaintext = secretboxOpenOrNull(aead.key, aead.nonce, message.ciphertext);
  return plaintext ? { ok: true, plaintext } : { ok: false, reason: "bad-body" };
}

/** A message the chain walked past earlier: its kept key is used once and deleted. */
function openSkipped(
  state: PeerSenderKey,
  message: GroupMessage,
  kept: SkippedGroupKey,
  nowMs: number,
): GroupDecryptResult {
  const aead = messageAead(kept.messageKey, message.context);
  const plaintext = secretboxOpenOrNull(aead.key, aead.nonce, message.ciphertext);
  if (!plaintext) return { ok: false, reason: "bad-body" };
  return {
    ok: true,
    // Deleted on first use, never marked: a replay of the same number must not
    // open twice.
    state: { ...state, skipped: liveSkipped(state.skipped, nowMs).filter(k => k !== kept) },
    plaintext,
  };
}

/**
 * Walk forward to the message's number, keeping the keys passed over — the
 * messages they belong to may still arrive — and open it last, so a
 * body that does not open moves nothing.
 */
function openAhead(state: PeerSenderKey, message: GroupMessage, nowMs: number): GroupDecryptResult {
  const target = message.context.messageNumber;
  let chainKey = state.chainKey;
  let messageKey: Uint8Array | null = null;
  const passed: SkippedGroupKey[] = [];
  for (let n = state.messageNumber; n <= target; n++) {
    const step = stepSenderChain(chainKey);
    chainKey = step.nextChainKey;
    if (n === target) messageKey = step.messageKey;
    else passed.push({ messageNumber: n, messageKey: step.messageKey, storedAtMs: nowMs });
  }

  const aead = messageAead(messageKey!, message.context);
  const plaintext = secretboxOpenOrNull(aead.key, aead.nonce, message.ciphertext);
  if (!plaintext) return { ok: false, reason: "bad-body" };

  return {
    ok: true,
    state: {
      ...state,
      chainKey,
      messageNumber: target + 1,
      skipped: boundSkipped([...liveSkipped(state.skipped, nowMs), ...passed]),
    },
    plaintext,
  };
}

/** Kept keys still inside the age bound: older ones wait for nothing. */
function liveSkipped(skipped: readonly SkippedGroupKey[], nowMs: number): SkippedGroupKey[] {
  return skipped.filter(k => !isSkippedKeyExpired(k.storedAtMs, nowMs));
}

/** The newest `MAX_SKIP_STORED`, oldest evicted first — the pairwise rule, unchanged. */
function boundSkipped(skipped: SkippedGroupKey[]): SkippedGroupKey[] {
  if (skipped.length <= MAX_SKIP_STORED) return skipped;
  return [...skipped]
    .sort((a, b) => a.messageNumber - b.messageNumber)
    .slice(skipped.length - MAX_SKIP_STORED);
}

/** The public half a distribution carries, derived from what we keep. */
export function senderKeyPublicHalf(state: OwnSenderKey): {
  chainKey: Uint8Array;
  signingPublicKey: Uint8Array;
  epoch: number;
  messageNumber: number;
} {
  return {
    chainKey: state.chainKey,
    signingPublicKey: ed25519KeyPairFromSeed(state.signingSeed).publicKey,
    epoch: state.epoch,
    messageNumber: state.messageNumber,
  };
}

/** Constant-time-ish equality; these are public hashes, so length-first is fine. */
function sameHash(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function requireKey(what: string, key: Uint8Array): void {
  if (key.length !== KEY_BYTES) {
    throw new SenderKeyError(`${what} must be ${KEY_BYTES} bytes, got ${key.length}`);
  }
}
