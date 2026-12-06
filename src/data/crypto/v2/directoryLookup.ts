/**
 * The private directory: what a device computes to find an
 * account by its exact username or pair code without the server ever reading
 * the name, and the sealed, signed intro record the answer is.
 *
 * THE CONSTRUCTION. RFC 9497 VOPRF (mode 0x01, ristretto255-SHA512), the one the
 * intro tokens run (`introToken.ts`, `voprf.rs`), under the namespace's DIRECTORY
 * key: `skD, pkD = DeriveKeyPair(HKDF(USERNAME_PEPPER, "anchat-directory-seed-v1"),
 * "anchat-directory-key-v1")`, permanent, no epoch. The device blinds
 *
 *   x = canonicalBytes([ "anchat-directory-v1", form, normalized ])
 *
 * the server evaluates it without seeing it and proves (DLEQ) that it used the one
 * key this build pins (the config overlay's `keys/directoryKeys.json`, imported
 * as `@deployment/directoryKeys`), and the device unblinds
 * to `y`, 64 bytes only the server's key can compute and only someone who knows
 * the name can obtain. From `y`:
 *
 *   tag        = hex(SHA-256(canonicalBytes([ "anchat-directory-tag-v1", y ])))
 *   record_key = HKDF-SHA-256(y, salt = empty, canonicalBytes([ "anchat-intro-record-v2", form ]), 32)
 *
 * The tag is what the server stores for a username and a pair code (it computes
 * the same `y` from the plaintext it receives at registration, `oh.DirectoryTagOf`);
 * the record key opens the account's intro record, which the server stores and
 * cannot open. The proof is checked against the PINNED key, so the server cannot
 * evaluate one searcher under a key of its own and recognise them later.
 *
 * THE RECORD, exactly `INTRO_RECORD_BYTES`:
 *
 *   plain = canonicalBytes([ "anchat-intro-record-v2", suite, form, user_id, intro_door_id,
 *                            intro_door_token, door_expires_min, published_min, device_id, sig ])
 *   sig   = Ed25519(I_dev, canonicalBytes([ "anchat-intro-record-sig-v2", suite, form, user_id,
 *                            intro_door_id, intro_door_token, door_expires_min, published_min,
 *                            device_id ]))
 *
 * v2 carries the door's id beside its token: the finder's
 * request is deposited through that door and the device holds every door by
 * its id (the contact record's `peer_intro`, the deposit's intro-token uses,
 * the door sockets), and v1 named the door by its token alone, so a found
 * account could not be asked. The label is in the record key, so a v1 record
 * does not open under v2 (`INTRO_RECORD_ABSENT`) until its account republishes
 * (`introRecordPublishedMark`).
 *   blob  = nonce(24) ‖ secretbox(record_key, nonce, u32be(len) ‖ plain ‖ zeros)
 *
 * Every refusal is by name. A blob that does not open is `INTRO_RECORD_ABSENT`:
 * the server answers random bytes of the same length for "no such name", "Invite
 * Only", "vanished" and "no record", and the device cannot and must not tell them
 * apart. A blob that OPENS and is not a record is `INTRO_RECORD_MALFORMED` — only
 * someone who holds the record key wrote it, a different fact. A record whose
 * signature does not verify under the device the account's roster lists is
 * `INTRO_RECORD_UNSIGNED` (the caller supplies that verified key). A record under
 * a suite this build does not know is `UnsupportedSuiteError`, as everywhere.
 */

// eslint-disable-next-line @typescript-eslint/triple-slash-reference -- the declaration of the Metro-resolved name must reach every type check that loads this file, the tests' included (their tsconfig takes no .d.ts from src/)
/// <reference path="../../../config/deploymentPins.d.ts" />
import directoryKeys from "@deployment/directoryKeys";
import { NAMESPACE_ID } from "@/shared/oramaNetwork";

import {
  CryptoAuthenticationError,
  CryptoCoreError,
  CryptoProofError,
  ed25519SignDetached,
  hkdfSha256,
  randomBytes,
  secretboxOpen,
  secretboxSeal,
  sha256,
  voprfBlind,
  voprfFinalizeBatch,
} from "../core";
import { fromBase64, toBase64, toHex } from "../utils/encoding";
import { canonicalBytes, parseCanonical } from "./canonical";
import { requireKnownSuite } from "./cipherSuite";
import { verifyEd25519Strict } from "./ed25519Strict";
import { isUserId } from "./senderCert";
import { isDeviceId } from "./rosterWire";
import { VOPRF_ELEMENT_BYTES, VOPRF_OUTPUT_BYTES, VOPRF_PROOF_BYTES } from "./introToken";

export const DIRECTORY_INPUT_LABEL = "anchat-directory-v1";
export const DIRECTORY_TAG_LABEL = "anchat-directory-tag-v1";
/** The record key's info AND the record's own label: one structure, one name. */
export const INTRO_RECORD_LABEL = "anchat-intro-record-v2";
export const INTRO_RECORD_SIG_LABEL = "anchat-intro-record-sig-v2";

/**
 * What a `directory-secret` record's `published` says of a form's record sealed
 * now through the intro door `doorId`: the format and the door. A record sealed
 * in another format or through another door is sealed again.
 */
export function introRecordPublishedMark(doorId: string): string {
  return `${INTRO_RECORD_LABEL}:${doorId}`;
}
/** Every record the server answers is exactly this long, found or not. */
export const INTRO_RECORD_BYTES = 2048;
export const INTRO_RECORD_NONCE_BYTES = 24;
const SECRETBOX_TAG_BYTES = 16;
/** `u32be(len) ‖ plain ‖ zeros`: what the box holds. */
export const INTRO_RECORD_PADDED_BYTES =
  INTRO_RECORD_BYTES - INTRO_RECORD_NONCE_BYTES - SECRETBOX_TAG_BYTES;
const SIGNATURE_BYTES = 64;
const RECORD_FIELDS = 10;
const DOOR_ID = /^[0-9a-f]{32}$/;

/** Which reading of a typed text a lookup asks: the two the server tags. */
export type DirectoryForm = "username" | "code";
export const DIRECTORY_FORMS: readonly DirectoryForm[] = ["username", "code"];

export type DirectoryRefusal =
  /** This build pins no directory key for the namespace: no request is sent. */
  | "DIRECTORY_KEY_NOT_PINNED"
  /** `directoryKeys.json` is not a pin list: a defect of the build. */
  | "DIRECTORY_KEY_LIST_MALFORMED"
  /** The evaluation's proof does not verify under the pinned key. */
  | "DIRECTORY_PROOF_INVALID"
  /** An answer that is not an answer to this request (count, encoding). */
  | "DIRECTORY_ANSWER_MALFORMED"
  /** The record does not open under the name's key: no account to name. */
  | "INTRO_RECORD_ABSENT"
  /** The record opens and is not a record of this shape. */
  | "INTRO_RECORD_MALFORMED"
  /** The record's signature does not verify under the account's listed device. */
  | "INTRO_RECORD_UNSIGNED";

export class DirectoryError extends Error {
  readonly code: DirectoryRefusal;
  readonly reason?: string;
  constructor(code: DirectoryRefusal, reason?: string) {
    super(reason ? `${code}: ${reason}` : code);
    this.name = "DirectoryError";
    this.code = code;
    this.reason = reason;
  }
}

// --- the name, in the one form the server tags ---------------------------------

/** `oramahost.NormalizeUsername`: a letter, then letters, digits or `_`, at most 32; lower case. */
const USERNAME_SHAPE = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
/** `oramahost.IsPairCodeShape`: 6 symbols of A-Z without I and O, and 2-9. */
const PAIR_CODE_SHAPE = /^[A-HJ-NP-Z2-9]{6}$/;

/**
 * The normalised value of `raw` read as `form`, or null when the text does not
 * have that form's shape (it then has no tag, and nothing is asked for it). The
 * caller strips spaces and one leading `@` for a username first
 * (`searchableUserQuery`); a code is trimmed and upper-cased here, as the server
 * does (`NormalizePairCode`).
 */
export function normalizeDirectoryValue(form: DirectoryForm, raw: string): string | null {
  if (form === "username") return USERNAME_SHAPE.test(raw) ? raw.toLowerCase() : null;
  const code = raw.trim().toUpperCase();
  return PAIR_CODE_SHAPE.test(code) ? code : null;
}

/** `x`: the VOPRF input of a normalised value. */
export function directoryInput(form: DirectoryForm, normalized: string): Uint8Array {
  if (normalizeDirectoryValue(form, normalized) !== normalized) {
    throw new Error(`directoryInput: ${form} value is not in its normalised form`);
  }
  return canonicalBytes([DIRECTORY_INPUT_LABEL, form, normalized]);
}

/** The tag the server stores for the value whose VOPRF output is `y`. */
export function directoryTag(y: Uint8Array): string {
  if (y.length !== VOPRF_OUTPUT_BYTES) throw new Error("directoryTag: y is not 64 bytes");
  return toHex(sha256(canonicalBytes([DIRECTORY_TAG_LABEL, y])));
}

/** The key that opens (and seals) the form's intro record. */
export function introRecordKey(y: Uint8Array, form: DirectoryForm): Uint8Array {
  if (y.length !== VOPRF_OUTPUT_BYTES) throw new Error("introRecordKey: y is not 64 bytes");
  return hkdfSha256(y, undefined, canonicalBytes([INTRO_RECORD_LABEL, form]), 32);
}

/** What one form's evaluation gives: everything a lookup or a publication needs. */
export interface DirectorySecret {
  form: DirectoryForm;
  normalized: string;
  y: Uint8Array;
  tag: string;
  recordKey: Uint8Array;
}

export function directorySecretOf(
  form: DirectoryForm,
  normalized: string,
  y: Uint8Array,
): DirectorySecret {
  return { form, normalized, y, tag: directoryTag(y), recordKey: introRecordKey(y, form) };
}

// --- the pinned directory key ----------------------------------------------------

/** Standard base64 of exactly `length` bytes in its one spelling, or null. */
function fromBase64Exact(text: unknown, length: number): Uint8Array | null {
  if (typeof text !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return null;
  const bytes = fromBase64(text);
  return bytes.length === length && toBase64(bytes) === text ? bytes : null;
}

/**
 * Read a directory pin list: `{ "<network>/<namespace>": { "public_key": "<b64 32>" } }`.
 * One key per namespace and no epoch: the key is derived from the namespace's
 * permanent pepper (a pepper change orphans every tag, so it is a new namespace).
 */
export function readDirectoryKeyPins(raw: unknown): Map<string, Uint8Array> {
  const bad = (reason: string) => new DirectoryError("DIRECTORY_KEY_LIST_MALFORMED", reason);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw bad("not an object");
  const pins = new Map<string, Uint8Array>();
  for (const [namespace, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!NAMESPACE_ID.test(namespace)) {
      throw bad(`key ${JSON.stringify(namespace)} is not <network>/<namespace>`);
    }
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw bad(`${namespace}: not an object`);
    }
    const fields = Object.keys(entry).sort().join(",");
    if (fields !== "public_key") throw bad(`${namespace}: fields ${fields}`);
    const key = fromBase64Exact((entry as { public_key: unknown }).public_key, VOPRF_ELEMENT_BYTES);
    if (!key) throw bad(`${namespace}: public_key`);
    pins.set(namespace, key);
  }
  return pins;
}

let buildPins: Map<string, Uint8Array> | null = null;

/** The directory key this build pins for `namespace` (`ENV.NAMESPACE_ID`, `<network>/<namespace>`), or `DIRECTORY_KEY_NOT_PINNED`. */
export function pinnedDirectoryKey(namespace: string): Uint8Array {
  buildPins ??= readDirectoryKeyPins(directoryKeys as unknown);
  const key = buildPins.get(namespace);
  if (!key) throw new DirectoryError("DIRECTORY_KEY_NOT_PINNED", namespace);
  return key;
}

// --- one evaluation: blind, then check the proof and unblind ---------------------

interface PendingForm {
  form: DirectoryForm;
  normalized: string;
  input: Uint8Array;
  blind: Uint8Array;
  blindedElement: Uint8Array;
}

/** A request in flight. Holds the blinds: kept in memory, never stored or logged. */
export interface PendingDirectoryEvaluation {
  readonly namespace: string;
  readonly forms: readonly PendingForm[];
}

/**
 * Blind each `{form, normalized}` (one or two, the readings a text has: one
 * query, one token). Refused before any request exists when this build pins no
 * directory key: a token would be spent on an answer the device cannot check.
 */
export function prepareDirectoryEvaluation(
  namespace: string,
  values: ReadonlyArray<{ form: DirectoryForm; normalized: string }>,
): { blinded: string[]; pending: PendingDirectoryEvaluation } {
  if (values.length < 1 || values.length > 2) {
    throw new RangeError(`prepareDirectoryEvaluation: ${values.length} values, not 1 or 2`);
  }
  if (new Set(values.map(v => v.form)).size !== values.length) {
    throw new Error("prepareDirectoryEvaluation: a form asked twice");
  }
  pinnedDirectoryKey(namespace);
  const forms = values.map(({ form, normalized }) => {
    const input = directoryInput(form, normalized);
    const { blind, blindedElement } = voprfBlind(input);
    return { form, normalized, input, blind, blindedElement };
  });
  return { blinded: forms.map(f => toBase64(f.blindedElement)), pending: { namespace, forms } };
}

/**
 * Check `directory.evaluate`'s answer against the pinned key and unblind it. No
 * secret exists unless the proof over every element holds.
 */
export function finishDirectoryEvaluation(
  pending: PendingDirectoryEvaluation,
  answer: unknown,
): DirectorySecret[] {
  const publicKey = pinnedDirectoryKey(pending.namespace);
  const malformed = (reason: string) => new DirectoryError("DIRECTORY_ANSWER_MALFORMED", reason);
  if (typeof answer !== "object" || answer === null) throw malformed("not an object");
  const a = answer as Record<string, unknown>;
  if (!Array.isArray(a.evaluated) || a.evaluated.length !== pending.forms.length) {
    throw malformed("evaluated count");
  }
  const evaluated = a.evaluated.map((e, i) => {
    const bytes = fromBase64Exact(e, VOPRF_ELEMENT_BYTES);
    if (!bytes) throw malformed(`evaluated ${i}`);
    return bytes;
  });
  const proof = fromBase64Exact(a.proof, VOPRF_PROOF_BYTES);
  if (!proof) throw malformed("proof");
  let ys: Uint8Array[];
  try {
    ys = voprfFinalizeBatch(
      publicKey,
      pending.forms.map(f => f.input),
      pending.forms.map(f => f.blind),
      pending.forms.map(f => f.blindedElement),
      evaluated,
      proof,
    );
  } catch (e) {
    if (e instanceof CryptoProofError) throw new DirectoryError("DIRECTORY_PROOF_INVALID");
    if (e instanceof CryptoCoreError && e.kind === "AnswerMalformed") throw malformed(e.message);
    throw e;
  }
  return pending.forms.map((f, i) => directorySecretOf(f.form, f.normalized, ys[i]));
}

// --- the intro record --------------------------------------------------------------

export interface IntroRecordFields {
  suite: number;
  form: DirectoryForm;
  userId: string;
  /** The intro door's id (32 lowercase hex), as Orama minted it. */
  introDoorId: string;
  /** The intro door's capability token, as Orama minted it. */
  introDoorToken: string;
  /** The intro door's expiry, unix minutes. */
  doorExpiresMin: number;
  /** When the record was sealed, unix minutes. */
  publishedMin: number;
  /** The device whose `I_dev` signed it. */
  deviceId: string;
}

export interface IntroRecord extends IntroRecordFields {
  sig: Uint8Array;
}

function requireRecordFields(f: IntroRecordFields): void {
  requireKnownSuite(f.suite, "intro record");
  if (f.form !== "username" && f.form !== "code") throw new Error("intro record: form");
  if (!isUserId(f.userId)) throw new Error("intro record: user id");
  if (!isDeviceId(f.deviceId)) throw new Error("intro record: device id");
  if (!DOOR_ID.test(f.introDoorId)) throw new Error("intro record: door id");
  if (f.introDoorToken === "") throw new Error("intro record: no door token");
  for (const [what, v] of [
    ["door_expires_min", f.doorExpiresMin],
    ["published_min", f.publishedMin],
  ] as const) {
    if (!Number.isSafeInteger(v) || v < 0) throw new Error(`intro record: ${what}`);
  }
}

/** The bytes `I_dev` signs. */
export function introRecordSigBytes(f: IntroRecordFields): Uint8Array {
  return canonicalBytes([
    INTRO_RECORD_SIG_LABEL,
    f.suite,
    f.form,
    f.userId,
    f.introDoorId,
    f.introDoorToken,
    f.doorExpiresMin,
    f.publishedMin,
    f.deviceId,
  ]);
}

function recordPlain(r: IntroRecord): Uint8Array {
  return canonicalBytes([
    INTRO_RECORD_LABEL,
    r.suite,
    r.form,
    r.userId,
    r.introDoorId,
    r.introDoorToken,
    r.doorExpiresMin,
    r.publishedMin,
    r.deviceId,
    r.sig,
  ]);
}

/** Sign a record with this device's identity key (`seed ‖ public`, 64 bytes). */
export function signIntroRecord(f: IntroRecordFields, deviceSecretKey: Uint8Array): IntroRecord {
  requireRecordFields(f);
  return { ...f, sig: ed25519SignDetached(introRecordSigBytes(f), deviceSecretKey) };
}

/** Sign a record through a signer that holds the key (the composition root's `signAsThisDevice`). */
export async function signIntroRecordWith(
  f: IntroRecordFields,
  sign: (message: Uint8Array) => Promise<Uint8Array>,
): Promise<IntroRecord> {
  requireRecordFields(f);
  const sig = await sign(introRecordSigBytes(f));
  if (sig.length !== SIGNATURE_BYTES) throw new Error("signIntroRecordWith: not a signature");
  return { ...f, sig };
}

/** Seal a signed record under its form's record key, padded to `INTRO_RECORD_BYTES`. */
export function sealIntroRecord(
  record: IntroRecord,
  recordKey: Uint8Array,
  nonce: Uint8Array = randomBytes(INTRO_RECORD_NONCE_BYTES),
): Uint8Array {
  requireRecordFields(record);
  if (record.sig.length !== SIGNATURE_BYTES) throw new Error("sealIntroRecord: signature length");
  if (nonce.length !== INTRO_RECORD_NONCE_BYTES) throw new Error("sealIntroRecord: nonce length");
  const plain = recordPlain(record);
  if (4 + plain.length > INTRO_RECORD_PADDED_BYTES) {
    throw new Error(`sealIntroRecord: a record of ${plain.length} bytes does not fit`);
  }
  const padded = new Uint8Array(INTRO_RECORD_PADDED_BYTES);
  new DataView(padded.buffer).setUint32(0, plain.length, false);
  padded.set(plain, 4);
  const blob = new Uint8Array(INTRO_RECORD_BYTES);
  blob.set(nonce, 0);
  blob.set(secretboxSeal(recordKey, nonce, padded), INTRO_RECORD_NONCE_BYTES);
  return blob;
}

const dec = new TextDecoder("utf-8", { fatal: true });

function decimal(bytes: Uint8Array, what: string): number {
  const text = textOf(bytes, what);
  if (!/^(0|[1-9][0-9]*)$/.test(text) || !Number.isSafeInteger(Number(text))) {
    throw new DirectoryError("INTRO_RECORD_MALFORMED", `${what} is not a canonical decimal`);
  }
  return Number(text);
}

function textOf(bytes: Uint8Array, what: string): string {
  try {
    return dec.decode(bytes);
  } catch {
    throw new DirectoryError("INTRO_RECORD_MALFORMED", `${what} is not text`);
  }
}

/**
 * Open a record found for `form`. `INTRO_RECORD_ABSENT` when it does not open;
 * `INTRO_RECORD_MALFORMED` when it opens and is not a record, or is a record of
 * another form (a username record answered for a code is not this answer). The
 * signature is NOT checked here: that needs the account's verified roster
 * (`verifyIntroRecord`).
 */
export function openIntroRecord(
  blob: Uint8Array,
  recordKey: Uint8Array,
  form: DirectoryForm,
): IntroRecord {
  if (blob.length !== INTRO_RECORD_BYTES) {
    // The server answers every slot at exactly this length; another length is
    // not an answer at all.
    throw new DirectoryError("DIRECTORY_ANSWER_MALFORMED", `a record of ${blob.length} bytes`);
  }
  let padded: Uint8Array;
  try {
    padded = secretboxOpen(
      recordKey,
      blob.subarray(0, INTRO_RECORD_NONCE_BYTES),
      blob.subarray(INTRO_RECORD_NONCE_BYTES),
    );
  } catch (e) {
    if (e instanceof CryptoAuthenticationError) throw new DirectoryError("INTRO_RECORD_ABSENT");
    throw e;
  }
  const malformed = (reason: string) => new DirectoryError("INTRO_RECORD_MALFORMED", reason);
  const length = new DataView(padded.buffer, padded.byteOffset, 4).getUint32(0, false);
  if (4 + length > padded.length) throw malformed("length runs past the box");
  for (let i = 4 + length; i < padded.length; i++) {
    if (padded[i] !== 0) throw malformed("padding is not zeros");
  }
  let fields: Uint8Array[];
  try {
    fields = parseCanonical(padded.subarray(4, 4 + length));
  } catch (e) {
    throw malformed((e as Error).message);
  }
  if (fields.length !== RECORD_FIELDS) throw malformed(`${fields.length} fields`);
  if (textOf(fields[0], "label") !== INTRO_RECORD_LABEL) throw malformed("label");
  // A suite this build does not know is UnsupportedSuiteError, by name and
  // unchanged: the record is intact and opens on a build that knows it. Zero is
  // MissingSuiteError, a record nobody wrote right.
  const suite = requireKnownSuite(decimal(fields[1], "suite"), "intro record");
  const recordForm = textOf(fields[2], "form");
  if (recordForm !== form) throw malformed(`a ${recordForm} record answered for ${form}`);
  const userId = textOf(fields[3], "user id");
  if (!isUserId(userId)) throw malformed("user id");
  const introDoorId = textOf(fields[4], "door id");
  if (!DOOR_ID.test(introDoorId)) throw malformed("door id");
  const introDoorToken = textOf(fields[5], "door token");
  if (introDoorToken === "") throw malformed("door token");
  const doorExpiresMin = decimal(fields[6], "door_expires_min");
  const publishedMin = decimal(fields[7], "published_min");
  const deviceId = textOf(fields[8], "device id");
  if (!isDeviceId(deviceId)) throw malformed("device id");
  const sig = fields[9];
  if (sig.length !== SIGNATURE_BYTES) throw malformed("signature length");
  return {
    suite,
    form,
    userId,
    introDoorId,
    introDoorToken,
    doorExpiresMin,
    publishedMin,
    deviceId,
    sig,
  };
}

/**
 * Hold a record to the account it names: the roster read through its own intro
 * door must be `record.userId`'s, list `record.deviceId`, and that device's
 * `I_dev` must have signed it. Each failure is `INTRO_RECORD_UNSIGNED`, its
 * reason saying which.
 */
export function verifyIntroRecord(
  record: IntroRecord,
  roster: { userId: string; identityKeyOf: (deviceId: string) => Uint8Array | null },
): void {
  if (roster.userId !== record.userId) {
    throw new DirectoryError("INTRO_RECORD_UNSIGNED", "the door's account is not the record's");
  }
  const key = roster.identityKeyOf(record.deviceId);
  if (!key) throw new DirectoryError("INTRO_RECORD_UNSIGNED", "the signer is not on the roster");
  if (!verifyEd25519Strict(record.sig, introRecordSigBytes(record), key)) {
    throw new DirectoryError("INTRO_RECORD_UNSIGNED", "the signature does not verify");
  }
}
