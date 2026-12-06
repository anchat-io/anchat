/**
 * The ring seal `r`.
 *
 * An incoming call's push carries `r`: who calls, which call, sealed for the callee's phone under the
 * ring key the callee handed the caller (`ringKey.ts`). The phone opens it in its PushKit / Android
 * handler, where the Rust core is not loaded (it is linked into the extension only and reached through
 * JSI), so the seal is built from what CryptoKit and `javax.crypto` hold: ChaCha20-Poly1305
 * (RFC 8439). Byte-exact:
 *
 *   plain (768 B) = canonicalBytes(["anchat-ring-v1", phase, caller_user_id, caller_device_id, call_id,
 *                                   media, started_at_ms, ring_deposit_id, call_kind, ring_id,
 *                                   party_user_ids]) ‖ zero bytes to exactly 768
 *   nonce (12)    = random
 *   r             = 0x01 ‖ nonce ‖ ChaCha20-Poly1305(K_ring, nonce,
 *                                   aad = "anchat-ring-v1" ‖ hex-decoded mailbox_id (16), plain)
 *                 = 797 bytes; on the wire standard base64 (1 064 characters)
 *
 * OPENING. Every ring key of the account the push's tag names is tried (a few hundred at most); the
 * plaintext's eleven frames must parse, the rest must be zero, and the caller it names must be the peer
 * the opening key was made for (the own key: the account itself). Anything else is `ring.unopened`.
 *
 * THE AEAD IS THE PHONE'S. The primitive is not in the crypto core and is never written in JS: the app
 * seals and opens through the same CryptoKit / javax.crypto code the push handlers use
 * (`anchat-notify`'s `ringAeadSeal` / `ringAeadOpen`, `RingSeal.swift` / `RingSeal.kt`). The framing,
 * the padding and the checks are here, once; the Swift and Kotlin openers are held to the vectors
 * (`tests/vectors/ring-seal.json`) by `ring-seal-native-source.test.ts` and a debug self-test.
 */
import { ringAeadOpen, ringAeadSeal } from "anchat-notify";
import { randomBytes, sha256 } from "@/data/crypto/core";
import { fromBase64, toBase64, toHex } from "@/data/crypto/utils/encoding";
import { canonicalBytes } from "./canonical";
import type { RingKeyEntry } from "./ringKey";

export const LABEL_RING = "anchat-ring-v1";
export const RING_VERSION = 0x01;
export const RING_PLAIN_BYTES = 768;
export const RING_NONCE_BYTES = 12;
export const RING_TAG_BYTES = 16;
/** 1 + 12 + 768 + 16. */
export const RING_SEALED_BYTES = 1 + RING_NONCE_BYTES + RING_PLAIN_BYTES + RING_TAG_BYTES;
/** Standard base64 of 797 bytes. */
export const RING_WIRE_CHARS = 1064;
/** The label of the CallKit UUID of a ring the phone could not open before its first unlock. */
export const LOCKED_RING_UUID_LABEL = "anchat-callkit-ring-locked-v1";

const RING_FIELDS = 11;
const MAILBOX_ID = /^[0-9a-f]{32}$/;
const DEPOSIT_ID = /^[0-9a-f]{32}$/;
const DECIMAL = /^(0|[1-9][0-9]*)$/;
const B64_32 = /^[A-Za-z0-9+/]{43}=$/;

export type RingPhase = "start" | "end";
export type RingMedia = "AUDIO" | "VIDEO";
export type RingCallKind = "p2p" | "mesh";

/** What a ring says, in the order it is sealed. */
export interface RingFields {
  phase: RingPhase;
  callerUserId: string;
  callerDeviceId: string;
  callId: string;
  media: RingMedia;
  startedAtMs: number;
  /** The 32-hex deposit_id of the deposit this `r` rides with. */
  ringDepositId: string;
  callKind: RingCallKind;
  /** "" for p2p; for mesh the invitation's id (the CallKit UUID input). */
  ringId: string;
  /** The other parties' user ids (mesh), none for p2p. */
  partyUserIds: string[];
}

/** An opened ring: its fields, and the key entry that opened it. */
export interface OpenedRing extends RingFields {
  /** The peer the opening key was made for (the caller; the account itself for the own key). */
  keyPeerUserId: string;
  keyGeneration: number;
}

export type RingSealFailure =
  /** The fields do not fit in 768 bytes: refused at seal. */
  | "RING_TOO_LARGE"
  /** A field is not what the format allows (seal or open). */
  | "ring-field-malformed"
  /** `r` is not 797 bytes, or its version is not 1. */
  | "ring-bad-envelope"
  /** The plaintext's frames do not parse, or the padding is not zero. */
  | "ring-plain-malformed"
  /** The caller it names is not the peer the opening key was made for. */
  | "ring-caller-mismatch";

export class RingSealError extends Error {
  constructor(
    public readonly reason: RingSealFailure,
    detail: string,
  ) {
    super(`${reason}: ${detail}`);
    this.name = "RingSealError";
  }
}

/** ChaCha20-Poly1305 (RFC 8439): `sealed` is ciphertext ‖ 16-byte tag. `open` answers null on a bad tag. */
export interface RingAead {
  seal(key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, plain: Uint8Array): Promise<Uint8Array>;
  open(
    key: Uint8Array,
    nonce: Uint8Array,
    aad: Uint8Array,
    sealed: Uint8Array,
  ): Promise<Uint8Array | null>;
}

/** The phone's own AEAD (CryptoKit / javax.crypto), the one the push handlers open with. */
export const nativeRingAead: RingAead = {
  async seal(key, nonce, aad, plain) {
    return fromBase64(
      await ringAeadSeal(toBase64(key), toBase64(nonce), toBase64(aad), toBase64(plain)),
    );
  },
  async open(key, nonce, aad, sealed) {
    const out = await ringAeadOpen(toBase64(key), toBase64(nonce), toBase64(aad), toBase64(sealed));
    return out === null ? null : fromBase64(out);
  },
};

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

function bad(detail: string): RingSealError {
  return new RingSealError("ring-field-malformed", detail);
}

/**
 * A 1:1 call's id: a canonical lower-case UUID, never the nil UUID. PushKit hands
 * it to CallKit as the call's UUID, and a string iOS cannot read as one can make it stop delivering
 * VoIP pushes to the app. Mirrored in RingSeal.swift / RingSeal.kt.
 */
const P2P_CALL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NIL_UUID = "00000000-0000-0000-0000-000000000000";

export function isP2pCallId(callId: string): boolean {
  return P2P_CALL_ID.test(callId) && callId !== NIL_UUID;
}

function nonEmptyId(value: string, what: string): void {
  if (typeof value !== "string" || value === "" || value.includes(",")) {
    throw bad(`${what} must be a non-empty id without a comma`);
  }
}

/** Checks every field the way the openers will; throws `ring-field-malformed` by name. */
export function checkRingFields(f: RingFields): void {
  if (f.phase !== "start" && f.phase !== "end") throw bad("phase");
  nonEmptyId(f.callerUserId, "caller_user_id");
  nonEmptyId(f.callerDeviceId, "caller_device_id");
  nonEmptyId(f.callId, "call_id");
  if (f.media !== "AUDIO" && f.media !== "VIDEO") throw bad("media");
  if (!Number.isSafeInteger(f.startedAtMs) || f.startedAtMs < 0) throw bad("started_at_ms");
  if (!DEPOSIT_ID.test(f.ringDepositId)) throw bad("ring_deposit_id");
  if (f.callKind === "p2p") {
    // MUTATION: any id taken — a ring whose call id is no UUID is handed to CallKit.
    if (!isP2pCallId(f.callId)) throw bad("call_id must be a lower-case UUID for p2p");
    if (f.ringId !== "") throw bad("ring_id must be empty for p2p");
    if (f.partyUserIds.length !== 0) throw bad("party_user_ids must be empty for p2p");
  } else if (f.callKind === "mesh") {
    if (typeof f.ringId !== "string" || f.ringId === "") throw bad("ring_id required for mesh");
    for (const p of f.partyUserIds) nonEmptyId(p, "a party user id");
  } else {
    throw bad("call_kind");
  }
}

/** The 768-byte plaintext. `RING_TOO_LARGE` when the fields do not fit. */
export function ringPlaintext(f: RingFields): Uint8Array {
  checkRingFields(f);
  const framed = canonicalBytes([
    LABEL_RING,
    f.phase,
    f.callerUserId,
    f.callerDeviceId,
    f.callId,
    f.media,
    f.startedAtMs,
    f.ringDepositId,
    f.callKind,
    f.ringId,
    f.partyUserIds.join(","),
  ]);
  if (framed.length > RING_PLAIN_BYTES) {
    throw new RingSealError("RING_TOO_LARGE", `${framed.length} > ${RING_PLAIN_BYTES} bytes`);
  }
  const plain = new Uint8Array(RING_PLAIN_BYTES);
  plain.set(framed);
  return plain;
}

/** Reads a 768-byte plaintext back: eleven frames, then zeros, every field checked. */
export function parseRingPlaintext(plain: Uint8Array): RingFields {
  const malformed = (d: string) => new RingSealError("ring-plain-malformed", d);
  if (plain.length !== RING_PLAIN_BYTES) throw malformed("not 768 bytes");
  const frames: Uint8Array[] = [];
  let o = 0;
  for (let i = 0; i < RING_FIELDS; i += 1) {
    if (o + 4 > plain.length) throw malformed("truncated frame header");
    const len =
      ((plain[o]! << 24) >>> 0) + (plain[o + 1]! << 16) + (plain[o + 2]! << 8) + plain[o + 3]!;
    o += 4;
    if (o + len > plain.length) throw malformed("a frame runs past the end");
    frames.push(plain.slice(o, o + len));
    o += len;
  }
  for (let i = o; i < plain.length; i += 1) {
    if (plain[i] !== 0) throw malformed("the padding is not zero");
  }
  let text: string[];
  try {
    text = frames.map(f => dec.decode(f));
  } catch {
    throw malformed("a field is not UTF-8");
  }
  const [label, phase, caller, device, callId, media, startedAt, depositId, kind, ringId, parties] =
    text as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
    ];
  if (label !== LABEL_RING) throw malformed("label");
  if (!DECIMAL.test(startedAt) || !Number.isSafeInteger(Number(startedAt))) {
    throw malformed("started_at_ms");
  }
  const fields: RingFields = {
    phase: phase as RingPhase,
    callerUserId: caller,
    callerDeviceId: device,
    callId,
    media: media as RingMedia,
    startedAtMs: Number(startedAt),
    ringDepositId: depositId,
    callKind: kind as RingCallKind,
    ringId,
    partyUserIds: parties === "" ? [] : parties.split(","),
  };
  try {
    checkRingFields(fields);
  } catch (e) {
    throw malformed(e instanceof Error ? e.message : String(e));
  }
  return fields;
}

/** `"anchat-ring-v1" ‖ the 16 bytes of the mailbox id`. */
export function ringAad(mailboxId: string): Uint8Array {
  if (!MAILBOX_ID.test(mailboxId)) throw bad("mailbox_id must be 32 lowercase hex");
  const label = enc.encode(LABEL_RING);
  const out = new Uint8Array(label.length + 16);
  out.set(label);
  for (let i = 0; i < 16; i += 1)
    out[label.length + i] = parseInt(mailboxId.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function keyBytes(key: string): Uint8Array {
  if (!B64_32.test(key)) throw bad("a ring key must be standard base64 of 32 bytes");
  return fromBase64(key);
}

/** Seals `fields` for the device whose mailbox is `mailboxId`, under `key` (base64 of 32 bytes). */
export async function sealRing(input: {
  aead: RingAead;
  key: string;
  mailboxId: string;
  fields: RingFields;
  /** Fixed only by the vectors; random otherwise. */
  nonce?: Uint8Array;
}): Promise<Uint8Array> {
  const plain = ringPlaintext(input.fields);
  const aad = ringAad(input.mailboxId);
  const nonce = input.nonce ?? randomBytes(RING_NONCE_BYTES);
  if (nonce.length !== RING_NONCE_BYTES) throw bad("the nonce must be 12 bytes");
  const sealed = await input.aead.seal(keyBytes(input.key), nonce, aad, plain);
  if (sealed.length !== RING_PLAIN_BYTES + RING_TAG_BYTES) {
    throw new RingSealError("ring-bad-envelope", "the AEAD answered the wrong length");
  }
  const r = new Uint8Array(RING_SEALED_BYTES);
  r[0] = RING_VERSION;
  r.set(nonce, 1);
  r.set(sealed, 1 + RING_NONCE_BYTES);
  return r;
}

/**
 * Opens `r` with the account's ring keys. Null when no key opens it (`ring.unopened`: an unknown or
 * stale key, another mailbox, a forged seal). Throws by name when a key opens it and what it holds is
 * not a ring, or names a caller the key was not made for: those are not "no key", they are a sender
 * that sealed something wrong.
 */
export async function openRing(input: {
  aead: RingAead;
  keys: readonly RingKeyEntry[];
  mailboxId: string;
  r: Uint8Array;
}): Promise<OpenedRing | null> {
  const { r } = input;
  if (r.length !== RING_SEALED_BYTES || r[0] !== RING_VERSION) {
    throw new RingSealError("ring-bad-envelope", "not a version 1 ring of 797 bytes");
  }
  const aad = ringAad(input.mailboxId);
  const nonce = r.slice(1, 1 + RING_NONCE_BYTES);
  const sealed = r.slice(1 + RING_NONCE_BYTES);
  for (const entry of input.keys) {
    const plain = await input.aead.open(keyBytes(entry.key), nonce, aad, sealed);
    if (plain === null) continue;
    const fields = parseRingPlaintext(plain);
    if (fields.callerUserId !== entry.peer_user_id) {
      throw new RingSealError(
        "ring-caller-mismatch",
        "the ring names a caller the opening key was not made for",
      );
    }
    return { ...fields, keyPeerUserId: entry.peer_user_id, keyGeneration: entry.generation };
  }
  return null;
}

/** `r` on the wire: standard base64, 1 064 characters. */
export function ringToWire(r: Uint8Array): string {
  if (r.length !== RING_SEALED_BYTES) throw new RingSealError("ring-bad-envelope", "not 797 bytes");
  return toBase64(r);
}

/** `r` from the wire; anything but standard base64 of exactly 797 bytes is refused by name. */
export function ringFromWire(text: string): Uint8Array {
  if (
    typeof text !== "string" ||
    text.length !== RING_WIRE_CHARS ||
    !/^[A-Za-z0-9+/]+$/.test(text.slice(0, -1))
  ) {
    throw new RingSealError("ring-bad-envelope", "not standard base64 of 797 bytes");
  }
  const r = fromBase64(text);
  if (r.length !== RING_SEALED_BYTES || toBase64(r) !== text) {
    throw new RingSealError("ring-bad-envelope", "not standard base64 of 797 bytes");
  }
  return r;
}

/** `r_hash` of a `call.ring` event: hex SHA-256 of the `r` sent to that device. */
export function ringHash(r: Uint8Array): string {
  return toHex(sha256(r));
}

/**
 * The CallKit UUID the iPhone reports a ring under when it cannot open it before the first unlock
 * (`ring.unopened_locked`): the first 16 bytes of SHA-256("anchat-callkit-ring-locked-v1" ‖ r), version 8
 * and the RFC 9562 variant, lower case. Mirrored in the AppDelegate (`lockedRingCallUUID`,
 * plugins/withPushKitAppDelegate.js); the app finds the call by it after the unlock and names it.
 */
export function lockedRingCallUuid(r: Uint8Array): string {
  if (r.length !== RING_SEALED_BYTES) throw new RingSealError("ring-bad-envelope", "not 797 bytes");
  const label = enc.encode(LOCKED_RING_UUID_LABEL);
  const input = new Uint8Array(label.length + r.length);
  input.set(label);
  input.set(r, label.length);
  const b = sha256(input).slice(0, 16);
  b[6] = (b[6]! & 0x0f) | 0x80;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const hex = toHex(b);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
