/**
 * LINKING A NEW DEVICE BY QR AND A TYPED CODE.
 *
 * The existing device A hands the account's recovery PHRASE to the new device D
 * over a relay, sealed to an ephemeral hybrid key of D, after the owner typed on
 * A the 6-digit code D shows and passed a step-up. D then joins by the ordinary
 * admission (`device.join-request`, approved by A without a second card). This
 * module is the pure half: every byte that crosses the relay, the code, and the
 * grant. The two state machines are `core/use-cases/deviceLink/`.
 *
 *   qr_body    = canonical([ "anchat-link-qr-v1", suite, rv_id(16), link_secret(32), u32be(expires_min) ])
 *   QR text    = "ANCHATLINK1:" ‖ base64url(qr_body)
 *   relay_auth = HKDF-SHA-256(link_secret, salt = rv_id, "anchat-link-relay-auth-v1", 32)
 *   k_slot(i)  = HKDF-SHA-256(link_secret, salt = rv_id, "anchat-link-slot-v1" ‖ u8(i), 32)
 *   blob_i     = nonce(24) ‖ secretbox(k_slot(i), nonce, u32be(len) ‖ body ‖ zeros)   -- 4096 bytes
 *
 *   HELLO      = canonical([ "anchat-link-hello-v1", suite, device_id, I_dev_ed25519, I_dev_x25519,
 *                            I_dev_mlkem, eph_x25519, eph_mlkem, platform, display_name, commit ])
 *   commit     = SHA-256(canonical([ "anchat-link-commit-v1", qr_body, suite … display_name, nonce_D ]))
 *   CHALLENGE  = canonical([ "anchat-link-challenge-v1", nonce_A ])
 *   REVEAL     = canonical([ "anchat-link-reveal-v1", nonce_D ])
 *   GRANT      = canonical([ "anchat-link-grant-v1", sealed(2048) ]) | canonical([ "anchat-link-abort-v1", reason ])
 *   DONE       = canonical([ "anchat-link-done-v1", outcome ])
 *
 *   T          = SHA-256(canonical([ "anchat-link-transcript-v1", qr_body, HELLO, nonce_A, nonce_D ]))
 *   code       = be_u64(SHA-256("anchat-link-code-v1" ‖ T)[0..8]) mod 10^6, six digits
 *
 *   grant_plain = canonical([ "anchat-link-grant-v1", suite, T, user_id, I_acct_pub, genesis_hash,
 *                             head_version, head_hash, "bip39-phrase", phrase ])
 *   sealed      = sealToKey(label "anchat-link-grant-v1", context T, hybrid(eph_x25519, eph_mlkem), 2048)
 *
 * WHAT PROTECTS WHAT. The slot layer (`link_secret` from the QR) stops anyone who
 * did not see the QR from writing a slot and hides D's keys from the relay; it is
 * NOT what protects the phrase. The phrase is protected by the code — commit,
 * then reveal: D commits to its keys and `nonce_D` before it sees `nonce_A`, so
 * neither side can grind a code, and the code covers the whole transcript (both of
 * D's key sets) — and by the hybrid seal to D's ephemeral key (X25519 + ML-KEM-768:
 * a wallet seed is the harvest-now-decrypt-later case). The transcript hash is in
 * the seal's KDF context AND inside the plaintext.
 *
 * The vectors are `tests/vectors/device-link.json` (`device-link-crypto.test.ts`,
 * which also recomputes them outside this module). Every label here is used
 * nowhere else; changing one is a new protocol, never an edit.
 */

import {
  hkdfSha256,
  mlkem768PublicKeyFromSeed,
  randomBytes,
  secretboxOpenOrNull,
  secretboxSeal,
  sha256,
  x25519Generate,
} from "@/data/crypto/core";
import { openWithKey, sealToKey } from "@/data/crypto/core/glog";
import { constantTimeEqual, fromBase64UrlExact, toBase64Url } from "@/data/crypto/utils/encoding";
import { canonicalBytes, parseCanonical } from "./canonical";
import { isSuiteKnown } from "./cipherSuite";

// --- protocol constants -------------------------------------------------------

export const LINK_QR_PREFIX = "ANCHATLINK1:";
const LINK_QR_ANY_VERSION = /^ANCHATLINK(\d+):/;
export const LINK_QR_LABEL = "anchat-link-qr-v1";
export const LINK_RELAY_AUTH_INFO = "anchat-link-relay-auth-v1";
export const LINK_SLOT_INFO = "anchat-link-slot-v1";
export const LINK_HELLO_LABEL = "anchat-link-hello-v1";
export const LINK_COMMIT_LABEL = "anchat-link-commit-v1";
export const LINK_CHALLENGE_LABEL = "anchat-link-challenge-v1";
export const LINK_REVEAL_LABEL = "anchat-link-reveal-v1";
export const LINK_GRANT_LABEL = "anchat-link-grant-v1";
export const LINK_ABORT_LABEL = "anchat-link-abort-v1";
export const LINK_DONE_LABEL = "anchat-link-done-v1";
export const LINK_TRANSCRIPT_LABEL = "anchat-link-transcript-v1";
export const LINK_CODE_LABEL = "anchat-link-code-v1";
/** The only secret kind this build writes and reads: the BIP-39 phrase. */
export const LINK_SECRET_KIND_PHRASE = "bip39-phrase";

export const LINK_RV_ID_BYTES = 16;
export const LINK_SECRET_BYTES = 32;
export const LINK_NONCE_BYTES = 32;
export const LINK_KEY_BYTES = 32;
/** Every slot's blob, whatever it holds: the relay sees five opaque blobs of one size. */
export const LINK_SLOT_BYTES = 4096;
const SLOT_NONCE_BYTES = 24;
const SECRETBOX_TAG_BYTES = 16;
const SLOT_INNER_BYTES = LINK_SLOT_BYTES - SLOT_NONCE_BYTES - SECRETBOX_TAG_BYTES;
/** The largest body a slot carries (its 4-byte length apart). */
export const LINK_SLOT_BODY_MAX = SLOT_INNER_BYTES - 4;
/** The grant's seal, exactly: the phrase and the chain head, padded inside the box. */
export const LINK_GRANT_SEAL_BYTES = 2048;
/** How long a rendezvous lives without its next slot, and the QR's own life. */
export const LINK_LIFE_MIN = 5;
export const LINK_LIFE_MS = LINK_LIFE_MIN * 60_000;
/** How long A keeps its link session after the grant, to approve the join (the request's own life). */
export const LINK_APPROVAL_WINDOW_MS = 10 * 60_000;
export const LINK_DISPLAY_NAME_MAX_BYTES = 128;
export const LINK_PLATFORM_MAX_BYTES = 16;
const LINK_REASON_MAX_BYTES = 64;
const X25519_BYTES = 32;
const ED25519_BYTES = 32;
const MLKEM_PUBLIC_BYTES = 1184;
const MLKEM_SEED_BYTES = 64;
const HASH_BYTES = 32;

export type LinkSlot = 1 | 2 | 3 | 4 | 5;
export const LINK_SLOTS: readonly LinkSlot[] = [1, 2, 3, 4, 5];

// --- the named failures ---------------------------------------------

/**
 * Every way a link ends early, each its own fact. Logged as `deviceLink.<name>`
 * and shown with its own sentence (`deviceLinkProblem`, LNK-…). None falls back
 * to another path in silence.
 */
export type DeviceLinkReason =
  // A's preconditions, before any QR
  | "link-not-member"
  | "link-device-limit"
  | "link-no-phrase"
  // This phone's link codes for the day are used (its own five), or the account's day is
  // (its cap, devices added and removed many times today); both before any rendezvous.
  | "link-tokens-spent"
  | "link-tokens-spent-account"
  // The token could not be had otherwise: the network, the proof, the relay's refusal.
  | "link-token-unavailable"
  // A's question to the network, before the QR and again right before the grant: a join request made now would be refused — another device's request is open
  // (`join_pending`), or today's join requests are used (`join_quota`) — or the question could
  // not be asked. Nothing is handed over on any of the three.
  | "link-join-quota"
  | "link-join-pending"
  | "link-admission-unavailable"
  // D reading the QR
  | "link-qr-unreadable"
  | "link-qr-wrong-kind"
  | "link-qr-unsupported"
  | "link-qr-expired"
  // the relay
  | "link-relay-unavailable"
  | "link-rendezvous-gone"
  | "link-slot-taken"
  // A judging D's messages
  | "link-hello-malformed"
  | "link-commit-mismatch"
  | "link-code-mismatch"
  | "link-step-up-refused"
  // A's own steps after the code, each its own name: its verified
  // chain head, the phrase after the step-up, the approval's call
  | "link-own-chain-unavailable"
  | "link-phrase-unreadable"
  | "link-approval-failed"
  // D judging A's messages
  | "link-challenge-malformed"
  // either side
  | "link-expired"
  | "link-peer-aborted"
  /** The owner left the existing phone's link before the grant: written as A's abort. */
  | "link-cancelled"
  // D opening the grant
  | "link-grant-not-mine"
  | "link-grant-malformed"
  | "link-grant-transcript-mismatch"
  | "link-phrase-invalid"
  | "link-account-mismatch"
  | "link-account-exists-here"
  | "link-chain-behind"
  | "link-chain-mismatch"
  /**
   * The chain could not be READ (the network, the gateway) for the whole window:
   * an outage, never the alarm. The import is kept and the join goes on as an
   * ordinary one.
   */
  | "link-chain-unreachable"
  /** The gateway REFUSED the import's sign-in (an answer about the account): the import is erased. */
  | "link-sign-in-failed"
  /**
   * The import's sign-in met an outage (no answer, a gateway that could not
   * answer): the import is kept and tried again on the owner's word, as the
   * typed restore is.
   */
  | "link-sign-in-unreachable"
  /**
   * Either side: a step of this phone's own failed (not the relay, not the
   * peer, not the chain) — said by its own name, never drawn as the relay. After the import it erases nothing.
   */
  | "link-internal-error"
  // the join that follows
  | "link-request-mismatch"
  | "link-challenge-taken"
  | "link-approval-interrupted";

export const DEVICE_LINK_REASONS: readonly DeviceLinkReason[] = [
  "link-not-member",
  "link-device-limit",
  "link-no-phrase",
  "link-tokens-spent",
  "link-tokens-spent-account",
  "link-token-unavailable",
  "link-join-quota",
  "link-join-pending",
  "link-admission-unavailable",
  "link-qr-unreadable",
  "link-qr-wrong-kind",
  "link-qr-unsupported",
  "link-qr-expired",
  "link-relay-unavailable",
  "link-rendezvous-gone",
  "link-slot-taken",
  "link-hello-malformed",
  "link-commit-mismatch",
  "link-code-mismatch",
  "link-step-up-refused",
  "link-own-chain-unavailable",
  "link-phrase-unreadable",
  "link-approval-failed",
  "link-challenge-malformed",
  "link-expired",
  "link-peer-aborted",
  "link-cancelled",
  "link-grant-not-mine",
  "link-grant-malformed",
  "link-grant-transcript-mismatch",
  "link-phrase-invalid",
  "link-account-mismatch",
  "link-account-exists-here",
  "link-chain-behind",
  "link-chain-mismatch",
  "link-chain-unreachable",
  "link-sign-in-failed",
  "link-sign-in-unreachable",
  "link-internal-error",
  "link-request-mismatch",
  "link-challenge-taken",
  "link-approval-interrupted",
];

/** Reasons that mean someone or something is acting against the link: logged at error level. */
export const DEVICE_LINK_ALARMS: ReadonlySet<DeviceLinkReason> = new Set<DeviceLinkReason>([
  "link-slot-taken",
  "link-hello-malformed",
  "link-commit-mismatch",
  "link-challenge-malformed",
  "link-grant-not-mine",
  "link-grant-malformed",
  "link-grant-transcript-mismatch",
  "link-phrase-invalid",
  "link-account-mismatch",
  "link-chain-mismatch",
]);

export function isDeviceLinkReason(value: unknown): value is DeviceLinkReason {
  return typeof value === "string" && (DEVICE_LINK_REASONS as readonly string[]).includes(value);
}

export class DeviceLinkError extends Error {
  /**
   * @param reason what ended the link
   * @param peerReason for `link-peer-aborted`: the reason the other side wrote,
   *   when it is one this build names (else null: the peer's text is never shown)
   */
  constructor(
    readonly reason: DeviceLinkReason,
    readonly peerReason: DeviceLinkReason | null = null,
    detail?: string,
  ) {
    super(detail ? `${reason}: ${detail}` : reason);
    this.name = "DeviceLinkError";
  }
}

// --- small codecs ---------------------------------------------------------------

const utf8 = new TextEncoder();
const utf8Strict = new TextDecoder("utf-8", { fatal: true });

function text(bytes: Uint8Array, reason: DeviceLinkReason): string {
  try {
    return utf8Strict.decode(bytes);
  } catch {
    throw new DeviceLinkError(reason, null, "not UTF-8");
  }
}

function u32be(n: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n);
  return out;
}

function readU32be(b: Uint8Array): number {
  return new DataView(b.buffer, b.byteOffset, 4).getUint32(0);
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** A decimal written by `canonicalBytes` for a number, in its one spelling. */
function decimal(bytes: Uint8Array, reason: DeviceLinkReason, max: number): number {
  const s = text(bytes, reason);
  if (!/^(0|[1-9][0-9]{0,15})$/.test(s)) throw new DeviceLinkError(reason, null, "not a decimal");
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n > max) throw new DeviceLinkError(reason, null, "out of range");
  return n;
}

function frames(bytes: Uint8Array, count: number, reason: DeviceLinkReason): Uint8Array[] {
  let f: Uint8Array[];
  try {
    f = parseCanonical(bytes);
  } catch {
    throw new DeviceLinkError(reason, null, "framing");
  }
  if (f.length !== count) throw new DeviceLinkError(reason, null, `${f.length} fields`);
  return f;
}

function labelled(field: Uint8Array, label: string): boolean {
  return constantTimeEqual(field, utf8.encode(label));
}

function exact(field: Uint8Array, length: number, reason: DeviceLinkReason, what: string) {
  if (field.length !== length) throw new DeviceLinkError(reason, null, `${what} length`);
  return field;
}

/** A known suite, as `canonicalBytes` wrote it (decimal). */
function suiteOf(field: Uint8Array, reason: DeviceLinkReason): number {
  const suite = decimal(field, reason, 0xffff);
  if (!isSuiteKnown(suite)) throw new DeviceLinkError(reason, null, `suite ${suite}`);
  return suite;
}

// --- the QR -----------------------------------------------------------------------

export interface LinkQr {
  suite: number;
  rvId: Uint8Array;
  linkSecret: Uint8Array;
  /** Unix minutes: the minute A opened the rendezvous, plus 5. */
  expiresMin: number;
  /** `qr_body`, the bytes the commit and the transcript cover. */
  body: Uint8Array;
}

export function encodeLinkQr(fields: Omit<LinkQr, "body">): { body: Uint8Array; text: string } {
  if (fields.rvId.length !== LINK_RV_ID_BYTES) throw new Error("encodeLinkQr: rv_id is 16 bytes");
  if (fields.linkSecret.length !== LINK_SECRET_BYTES) {
    throw new Error("encodeLinkQr: link_secret is 32 bytes");
  }
  if (
    !Number.isInteger(fields.expiresMin) ||
    fields.expiresMin < 0 ||
    fields.expiresMin > 0xffffffff
  ) {
    throw new Error("encodeLinkQr: expires_min is a u32");
  }
  const body = canonicalBytes([
    LINK_QR_LABEL,
    fields.suite,
    fields.rvId,
    fields.linkSecret,
    u32be(fields.expiresMin),
  ]);
  return { body, text: `${LINK_QR_PREFIX}${toBase64Url(body)}` };
}

/** Whether a scanned text is a link QR of any version: what another scanner refuses by name. */
export function isLinkQrText(scanned: string): boolean {
  return LINK_QR_ANY_VERSION.test(scanned);
}

/**
 * Read a scanned text as a link QR. `isOtherKind` says whether it is a code this
 * app reads elsewhere (a friend QR): `link-qr-wrong-kind`, the sentence naming
 * the right screen. A link QR of another version or suite is
 * `link-qr-unsupported`; one past its minute `link-qr-expired`; anything else
 * `link-qr-unreadable`.
 */
export function decodeLinkQr(
  scanned: string,
  nowMin: number,
  isOtherKind: (scanned: string) => boolean,
): LinkQr {
  const version = LINK_QR_ANY_VERSION.exec(scanned);
  if (!version) {
    throw new DeviceLinkError(isOtherKind(scanned) ? "link-qr-wrong-kind" : "link-qr-unreadable");
  }
  if (`ANCHATLINK${version[1]}:` !== LINK_QR_PREFIX) {
    throw new DeviceLinkError("link-qr-unsupported", null, `version ${version[1]}`);
  }
  const encoded = scanned.slice(LINK_QR_PREFIX.length);
  const body = fromBase64UrlExact(encoded, Math.floor((encoded.length * 3) / 4));
  if (!body) throw new DeviceLinkError("link-qr-unreadable", null, "base64url");
  const f = frames(body, 5, "link-qr-unreadable");
  if (!labelled(f[0], LINK_QR_LABEL)) {
    const label = text(f[0], "link-qr-unreadable");
    // Another version of the body: a newer app wrote it.
    throw new DeviceLinkError(
      label.startsWith("anchat-link-qr-") ? "link-qr-unsupported" : "link-qr-unreadable",
      null,
      "label",
    );
  }
  let suite: number;
  try {
    suite = decimal(f[1], "link-qr-unreadable", 0xffff);
  } catch {
    throw new DeviceLinkError("link-qr-unreadable", null, "suite");
  }
  if (!isSuiteKnown(suite))
    throw new DeviceLinkError("link-qr-unsupported", null, `suite ${suite}`);
  const rvId = exact(f[2], LINK_RV_ID_BYTES, "link-qr-unreadable", "rv_id");
  const linkSecret = exact(f[3], LINK_SECRET_BYTES, "link-qr-unreadable", "link_secret");
  const expiresMin = readU32be(exact(f[4], 4, "link-qr-unreadable", "expires_min"));
  if (nowMin > expiresMin) throw new DeviceLinkError("link-qr-expired");
  return { suite, rvId, linkSecret, expiresMin, body };
}

/** A fresh rendezvous: its id, its secret and its QR's expiry minute. */
export function drawLinkRendezvous(nowMs: number): {
  rvId: Uint8Array;
  linkSecret: Uint8Array;
  expiresMin: number;
} {
  return {
    rvId: randomBytes(LINK_RV_ID_BYTES),
    linkSecret: randomBytes(LINK_SECRET_BYTES),
    expiresMin: Math.floor(nowMs / 60_000) + LINK_LIFE_MIN,
  };
}

// --- keys from link_secret ------------------------------------------------------

/** The bearer value both phones present to the relay (the server keeps its SHA-256). */
export function linkRelayAuth(qr: Pick<LinkQr, "rvId" | "linkSecret">): Uint8Array {
  return hkdfSha256(qr.linkSecret, qr.rvId, LINK_RELAY_AUTH_INFO, LINK_KEY_BYTES);
}

/** What `link.relay open` stores: hex(SHA-256(relay_auth)). */
export function linkRelayAuthHash(qr: Pick<LinkQr, "rvId" | "linkSecret">): Uint8Array {
  return sha256(linkRelayAuth(qr));
}

/** The key of slot `slot`: a blob moved to another slot does not open there. */
export function linkSlotKey(qr: Pick<LinkQr, "rvId" | "linkSecret">, slot: LinkSlot): Uint8Array {
  return hkdfSha256(
    qr.linkSecret,
    qr.rvId,
    concat(utf8.encode(LINK_SLOT_INFO), Uint8Array.of(slot)),
    LINK_KEY_BYTES,
  );
}

/** `nonce(24) ‖ secretbox(key, nonce, u32be(len) ‖ body ‖ zeros)`, exactly 4096 bytes. */
export function sealLinkSlot(key: Uint8Array, body: Uint8Array, nonce?: Uint8Array): Uint8Array {
  if (body.length > LINK_SLOT_BODY_MAX) {
    throw new Error(`sealLinkSlot: a body of ${body.length} bytes does not fit a slot`);
  }
  const n = nonce ?? randomBytes(SLOT_NONCE_BYTES);
  if (n.length !== SLOT_NONCE_BYTES) throw new Error("sealLinkSlot: the nonce is 24 bytes");
  const inner = new Uint8Array(SLOT_INNER_BYTES);
  inner.set(u32be(body.length), 0);
  inner.set(body, 4);
  const blob = concat(n, secretboxSeal(key, n, inner));
  inner.fill(0);
  return blob;
}

/**
 * The body of a slot's blob, or null when it does not open under the slot's key
 * or is not framed as `sealLinkSlot` frames (a length past the space, padding
 * that is not zero, a blob of another size). Null is the caller's to name: a
 * writer of a slot knew the QR (the relay checks its auth), so a blob that does
 * not open is a malformed message, never noise.
 */
export function openLinkSlot(key: Uint8Array, blob: Uint8Array): Uint8Array | null {
  if (blob.length !== LINK_SLOT_BYTES) return null;
  const inner = secretboxOpenOrNull(
    key,
    blob.slice(0, SLOT_NONCE_BYTES),
    blob.slice(SLOT_NONCE_BYTES),
  );
  if (!inner || inner.length !== SLOT_INNER_BYTES) return null;
  const length = readU32be(inner);
  if (length > LINK_SLOT_BODY_MAX) return null;
  for (let i = 4 + length; i < inner.length; i++) if (inner[i] !== 0) return null;
  return inner.slice(4, 4 + length);
}

// --- the messages --------------------------------------------------------------

export interface LinkHelloFields {
  suite: number;
  /** The device id D will be listed under. */
  deviceId: string;
  /** D's identity keys: the ones its credential will name. */
  ed25519Pub: Uint8Array;
  x25519Pub: Uint8Array;
  mlkemPub: Uint8Array;
  /** D's ephemeral hybrid key: what the grant is sealed to. */
  ephX25519Pub: Uint8Array;
  ephMlkemPub: Uint8Array;
  platform: string;
  displayName: string;
}

export interface LinkHello extends LinkHelloFields {
  commit: Uint8Array;
  /** The HELLO's bytes, as the transcript covers them. */
  body: Uint8Array;
}

function helloFieldList(f: LinkHelloFields): Array<string | number | Uint8Array> {
  return [
    f.suite,
    f.deviceId,
    f.ed25519Pub,
    f.x25519Pub,
    f.mlkemPub,
    f.ephX25519Pub,
    f.ephMlkemPub,
    f.platform,
    f.displayName,
  ];
}

function checkHelloFields(f: LinkHelloFields, reason: DeviceLinkReason): void {
  exact(f.ed25519Pub, ED25519_BYTES, reason, "I_dev_ed25519");
  exact(f.x25519Pub, X25519_BYTES, reason, "I_dev_x25519");
  exact(f.mlkemPub, MLKEM_PUBLIC_BYTES, reason, "I_dev_mlkem");
  exact(f.ephX25519Pub, X25519_BYTES, reason, "eph_x25519");
  exact(f.ephMlkemPub, MLKEM_PUBLIC_BYTES, reason, "eph_mlkem");
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(f.deviceId))
    throw new DeviceLinkError(reason, null, "device_id");
  const platform = utf8.encode(f.platform);
  if (platform.length < 1 || platform.length > LINK_PLATFORM_MAX_BYTES) {
    throw new DeviceLinkError(reason, null, "platform");
  }
  if (utf8.encode(f.displayName).length > LINK_DISPLAY_NAME_MAX_BYTES) {
    throw new DeviceLinkError(reason, null, "display_name");
  }
}

/**
 * D's commit to its keys and `nonce_D`, made BEFORE it sees `nonce_A`. It covers
 * `qr_body`: a commit made for another rendezvous does not open in this one.
 */
export function linkCommit(
  qrBody: Uint8Array,
  fields: LinkHelloFields,
  nonceD: Uint8Array,
): Uint8Array {
  exact(nonceD, LINK_NONCE_BYTES, "link-hello-malformed", "nonce_D");
  return sha256(canonicalBytes([LINK_COMMIT_LABEL, qrBody, ...helloFieldList(fields), nonceD]));
}

export function encodeLinkHello(fields: LinkHelloFields, commit: Uint8Array): Uint8Array {
  checkHelloFields(fields, "link-hello-malformed");
  exact(commit, HASH_BYTES, "link-hello-malformed", "commit");
  return canonicalBytes([LINK_HELLO_LABEL, ...helloFieldList(fields), commit]);
}

/** A's reading of slot 1. Anything else than a HELLO of this build: `link-hello-malformed`. */
export function decodeLinkHello(body: Uint8Array): LinkHello {
  const r = "link-hello-malformed";
  const f = frames(body, 11, r);
  if (!labelled(f[0], LINK_HELLO_LABEL)) throw new DeviceLinkError(r, null, "label");
  const fields: LinkHelloFields = {
    suite: suiteOf(f[1], r),
    deviceId: text(f[2], r),
    ed25519Pub: f[3],
    x25519Pub: f[4],
    mlkemPub: f[5],
    ephX25519Pub: f[6],
    ephMlkemPub: f[7],
    platform: text(f[8], r),
    displayName: text(f[9], r),
  };
  checkHelloFields(fields, r);
  return { ...fields, commit: exact(f[10], HASH_BYTES, r, "commit"), body };
}

/** Whether `nonceD` opens the HELLO's commit (constant time). */
export function linkCommitOpens(qrBody: Uint8Array, hello: LinkHello, nonceD: Uint8Array): boolean {
  if (nonceD.length !== LINK_NONCE_BYTES) return false;
  return constantTimeEqual(linkCommit(qrBody, hello, nonceD), hello.commit);
}

export function encodeLinkChallenge(nonceA: Uint8Array): Uint8Array {
  exact(nonceA, LINK_NONCE_BYTES, "link-challenge-malformed", "nonce_A");
  return canonicalBytes([LINK_CHALLENGE_LABEL, nonceA]);
}

export function decodeLinkChallenge(body: Uint8Array): Uint8Array {
  const r = "link-challenge-malformed";
  const f = frames(body, 2, r);
  if (!labelled(f[0], LINK_CHALLENGE_LABEL)) throw new DeviceLinkError(r, null, "label");
  return exact(f[1], LINK_NONCE_BYTES, r, "nonce_A");
}

export function encodeLinkReveal(nonceD: Uint8Array): Uint8Array {
  exact(nonceD, LINK_NONCE_BYTES, "link-hello-malformed", "nonce_D");
  return canonicalBytes([LINK_REVEAL_LABEL, nonceD]);
}

/** A's reading of slot 3: a REVEAL of D's, or `link-hello-malformed` (D's messages do not parse). */
export function decodeLinkReveal(body: Uint8Array): Uint8Array {
  const r = "link-hello-malformed";
  const f = frames(body, 2, r);
  if (!labelled(f[0], LINK_REVEAL_LABEL)) throw new DeviceLinkError(r, null, "label");
  return exact(f[1], LINK_NONCE_BYTES, r, "nonce_D");
}

function checkReason(reason: string): void {
  const n = utf8.encode(reason).length;
  if (n < 1 || n > LINK_REASON_MAX_BYTES) throw new Error(`a link reason of ${n} bytes`);
}

export function encodeLinkGrantSlot(sealed: Uint8Array): Uint8Array {
  if (sealed.length !== LINK_GRANT_SEAL_BYTES) throw new Error("encodeLinkGrantSlot: 2048 bytes");
  return canonicalBytes([LINK_GRANT_LABEL, sealed]);
}

export function encodeLinkAbort(reason: DeviceLinkReason): Uint8Array {
  checkReason(reason);
  return canonicalBytes([LINK_ABORT_LABEL, reason]);
}

export type LinkSlot4 =
  | { kind: "grant"; sealed: Uint8Array }
  /** A refused to send: `reason` when it is one this build names, else null. */
  | { kind: "abort"; reason: DeviceLinkReason | null };

/** D's reading of slot 4: a grant, an abort, or `link-grant-malformed`. */
export function decodeLinkSlot4(body: Uint8Array): LinkSlot4 {
  const r = "link-grant-malformed";
  const f = frames(body, 2, r);
  if (labelled(f[0], LINK_GRANT_LABEL)) {
    return { kind: "grant", sealed: exact(f[1], LINK_GRANT_SEAL_BYTES, r, "sealed") };
  }
  if (labelled(f[0], LINK_ABORT_LABEL)) {
    const reason = text(f[1], r);
    return { kind: "abort", reason: isDeviceLinkReason(reason) ? reason : null };
  }
  throw new DeviceLinkError(r, null, "label");
}

/** "joined", or the reason D's half ended. */
export type LinkOutcome = "joined" | DeviceLinkReason;

export function encodeLinkDone(outcome: LinkOutcome): Uint8Array {
  checkReason(outcome);
  return canonicalBytes([LINK_DONE_LABEL, outcome]);
}

/** A's reading of slot 5: "joined", a named reason, null for one it does not name. */
export function decodeLinkDone(body: Uint8Array): LinkOutcome | null {
  const r = "link-hello-malformed";
  const f = frames(body, 2, r);
  if (!labelled(f[0], LINK_DONE_LABEL)) throw new DeviceLinkError(r, null, "label");
  const outcome = text(f[1], r);
  if (outcome === "joined") return "joined";
  return isDeviceLinkReason(outcome) ? outcome : null;
}

// --- the transcript and the code -----------------------------------------------

/**
 * T: the hash of everything both sides saw — the QR, the HELLO (both of D's key
 * sets), and both nonces. The code, the grant's KDF context and the grant's own
 * plaintext all bind it.
 */
export function linkTranscriptHash(
  qrBody: Uint8Array,
  helloBody: Uint8Array,
  nonceA: Uint8Array,
  nonceD: Uint8Array,
): Uint8Array {
  exact(nonceA, LINK_NONCE_BYTES, "link-hello-malformed", "nonce_A");
  exact(nonceD, LINK_NONCE_BYTES, "link-hello-malformed", "nonce_D");
  return sha256(canonicalBytes([LINK_TRANSCRIPT_LABEL, qrBody, helloBody, nonceA, nonceD]));
}

/** The six digits both phones derive from T: be_u64(SHA-256(label ‖ T)[0..8]) mod 10^6. */
export function linkCode(transcriptHash: Uint8Array): string {
  exact(transcriptHash, HASH_BYTES, "link-hello-malformed", "T");
  const h = sha256(concat(utf8.encode(LINK_CODE_LABEL), transcriptHash));
  const v = new DataView(h.buffer, h.byteOffset, 8).getBigUint64(0);
  return (v % 1_000_000n).toString().padStart(6, "0");
}

/** Whether a typed code is the transcript's: six digits, compared in constant time. */
export function linkCodeMatches(typed: string, transcriptHash: Uint8Array): boolean {
  const expected = utf8.encode(linkCode(transcriptHash));
  const given = utf8.encode(typed);
  return /^[0-9]{6}$/.test(typed) && constantTimeEqual(given, expected);
}

// --- the grant ---------------------------------------------------------------------

/** What the grant carries: the phrase, the account, and A's verified chain head. */
export interface LinkGrantContent {
  userId: string;
  /** I_acct's public key: D derives it from the phrase and compares. */
  accountPublicKey: Uint8Array;
  /** H(genesis) of A's verified chain. */
  genesisHash: Uint8Array;
  headVersion: number;
  /** H(head) at `headVersion`. */
  headHash: Uint8Array;
  /** NFKD, lower case, single spaces: what the typed restore takes. */
  phrase: string;
}

/** The ephemeral hybrid key D draws for one link. Memory only; zeroed on every exit. */
export interface LinkEphemeralKey {
  x25519Secret: Uint8Array;
  x25519Pub: Uint8Array;
  mlkemSeed: Uint8Array;
  mlkemPub: Uint8Array;
}

export function drawLinkEphemeral(): LinkEphemeralKey {
  const x = x25519Generate();
  const mlkemSeed = randomBytes(MLKEM_SEED_BYTES);
  return {
    x25519Secret: x.secret,
    x25519Pub: x.public,
    mlkemSeed,
    mlkemPub: mlkem768PublicKeyFromSeed(mlkemSeed),
  };
}

export function zeroLinkEphemeral(key: LinkEphemeralKey | null): void {
  if (!key) return;
  key.x25519Secret.fill(0);
  key.mlkemSeed.fill(0);
}

export function drawLinkNonce(): Uint8Array {
  return randomBytes(LINK_NONCE_BYTES);
}

/** The phrase in the one spelling a grant carries: NFKD, lower case, single spaces. */
export function normalizeLinkPhrase(phrase: string): string {
  return phrase.normalize("NFKD").toLowerCase().trim().split(/\s+/).join(" ");
}

export function linkGrantPlaintext(
  suite: number,
  transcriptHash: Uint8Array,
  c: LinkGrantContent,
): Uint8Array {
  if (c.phrase !== normalizeLinkPhrase(c.phrase) || c.phrase === "") {
    throw new Error("linkGrantPlaintext: the phrase is not in its one spelling");
  }
  if (!Number.isSafeInteger(c.headVersion) || c.headVersion < 1) {
    throw new Error("linkGrantPlaintext: head_version");
  }
  exact(transcriptHash, HASH_BYTES, "link-grant-malformed", "T");
  exact(c.accountPublicKey, ED25519_BYTES, "link-grant-malformed", "account_public_key");
  exact(c.genesisHash, HASH_BYTES, "link-grant-malformed", "genesis_hash");
  exact(c.headHash, HASH_BYTES, "link-grant-malformed", "head_hash");
  return canonicalBytes([
    LINK_GRANT_LABEL,
    suite,
    transcriptHash,
    c.userId,
    c.accountPublicKey,
    c.genesisHash,
    c.headVersion,
    c.headHash,
    LINK_SECRET_KIND_PHRASE,
    c.phrase,
  ]);
}

/**
 * Seal the grant to D's ephemeral hybrid key, T in the KDF context. `seed` is the
 * derandomised form, for the vectors only.
 */
export function sealLinkGrant(input: {
  suite: number;
  transcriptHash: Uint8Array;
  recipient: { x25519Pub: Uint8Array; mlkemPub: Uint8Array };
  content: LinkGrantContent;
  seed?: Uint8Array;
}): Uint8Array {
  const plaintext = linkGrantPlaintext(input.suite, input.transcriptHash, input.content);
  try {
    return sealToKey({
      label: LINK_GRANT_LABEL,
      context: input.transcriptHash,
      recipient: {
        form: "hybrid",
        x25519Public: input.recipient.x25519Pub,
        mlkemPublic: input.recipient.mlkemPub,
      },
      plaintext,
      classBytes: LINK_GRANT_SEAL_BYTES,
      ...(input.seed ? { seed: input.seed } : {}),
    });
  } finally {
    plaintext.fill(0);
  }
}

/**
 * D's opening of the grant. Refusals, each by name: `link-grant-not-mine` (the
 * seal does not open under this key and T), `link-grant-malformed` (it opens and
 * does not parse as a grant of this build), `link-grant-transcript-mismatch` (the
 * inner T is not this transcript's — a grant for another link).
 */
export function openLinkGrant(input: {
  sealed: Uint8Array;
  transcriptHash: Uint8Array;
  key: LinkEphemeralKey;
}): LinkGrantContent {
  let opened;
  try {
    opened = openWithKey({
      label: LINK_GRANT_LABEL,
      context: input.transcriptHash,
      key: { form: "hybrid", x25519Secret: input.key.x25519Secret, mlkemSeed: input.key.mlkemSeed },
      sealed: input.sealed,
    });
  } catch (e) {
    throw new DeviceLinkError("link-grant-malformed", null, e instanceof Error ? e.name : "seal");
  }
  if (!opened.mine) throw new DeviceLinkError("link-grant-not-mine");
  const r = "link-grant-malformed";
  try {
    const f = frames(opened.plaintext, 10, r);
    if (!labelled(f[0], LINK_GRANT_LABEL)) throw new DeviceLinkError(r, null, "label");
    suiteOf(f[1], r);
    const innerT = exact(f[2], HASH_BYTES, r, "T");
    if (!constantTimeEqual(innerT, input.transcriptHash)) {
      throw new DeviceLinkError("link-grant-transcript-mismatch");
    }
    const userId = text(f[3], r);
    if (userId === "") throw new DeviceLinkError(r, null, "user_id");
    const content: LinkGrantContent = {
      userId,
      accountPublicKey: exact(f[4], ED25519_BYTES, r, "account_public_key"),
      genesisHash: exact(f[5], HASH_BYTES, r, "genesis_hash"),
      headVersion: decimal(f[6], r, Number.MAX_SAFE_INTEGER),
      headHash: exact(f[7], HASH_BYTES, r, "head_hash"),
      phrase: "",
    };
    if (content.headVersion < 1) throw new DeviceLinkError(r, null, "head_version");
    if (!labelled(f[8], LINK_SECRET_KIND_PHRASE)) throw new DeviceLinkError(r, null, "secret_kind");
    const phrase = text(f[9], r);
    if (phrase === "" || phrase !== normalizeLinkPhrase(phrase)) {
      throw new DeviceLinkError(r, null, "phrase spelling");
    }
    content.phrase = phrase;
    return content;
  } finally {
    opened.plaintext.fill(0);
  }
}
