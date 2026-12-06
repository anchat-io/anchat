/**
 * The deposit wire: what a sender leaves in a
 * recipient device's mailbox, and the only thing the delivery plane carries.
 *
 * WHAT THE SERVER SEES, AND NOTHING MORE
 *
 *   deposit = wire_version(1) ‖ suite(1) ‖ key_id(4) ‖ eph_x25519_pub(32) ‖
 *             mlkem_ct(1088) ‖ nonce(24) ‖ secretbox(key, nonce, P)
 *
 * A version, the recipient credential's suite, the first four bytes of the
 * recipient's delivery-key commitment, and a size that is a whole number of
 * classes. No sender, no conversation, no kind: those are inside the box. The
 * server checks the framing (`oh.CheckDepositFraming`) and cannot do more.
 *
 * THE OUTER SEAL
 *
 * A hybrid KEM to the recipient device's delivery key (`deliveryKey.ts`): one
 * X25519 exchange with a fresh ephemeral key and one ML-KEM-768 encapsulation,
 * both secrets length-framed into HKDF-SHA-256. The whole context — version,
 * suite, key id, both KEM transcripts, the mailbox and the recipient's two
 * public keys — goes into the HKDF `info`, so the key is fresh per deposit and
 * bound to all of it: a deposit moved to another mailbox, or re-sealed under a
 * swapped half, does not open. The box is XSalsa20-Poly1305 (`secretbox`), the
 * one AEAD the core already exports; binding the context into a fresh key is
 * the same binding an AAD would give.
 *
 * ONE SIZE CLASS FOR THE BUILD
 *
 * Every deposit is `k × DEPOSIT_CLASS_BYTES`, `k` the smallest that fits. The
 * plaintext is `u32be(len(D)) ‖ D ‖ zeros` and the opener refuses any other
 * encoding of the same D (`pad-class`): one valid deposit per plaintext, so
 * neither the pad nor the class can carry a channel.
 *
 * THE KIND NAMES HOW THE BODY IS OPENED, not what it means: which pairwise
 * envelope, in which session domain. What a message is stays a bound label
 * inside the ratchet seal, as it always was. The hint beside the body
 * (`sender_user_id`, `sender_device_id`) says which session to try and is
 * believed only once the envelope opened under it and the sender certificate
 * agrees (`senderCert.ts`).
 */

import { canonicalBytes, parseCanonical } from "./canonical";
import { requireKnownSuite, suiteByte } from "./cipherSuite";
import {
  DELIVERY_KEY_ID_BYTES,
  DeliveryKeyError,
  requireDeliveryKeysMatch,
  type DeliveryKeyPair,
  type DeliveryKeyRing,
} from "./deliveryKey";
import { ENVELOPE_CONFIRM, ENVELOPE_HANDSHAKE, ENVELOPE_RATCHET } from "./directEnvelope";
import { MLKEM_CIPHERTEXT_BYTES, X25519_BYTES } from "./pqxdh";
import { isDeviceId } from "./rosterWire";
import { isUserId } from "./senderCert";
import { GROUP_CONTENT_EVENT_TYPES } from "./groupEvent";
import { readRosterProof, RosterProofShapeError, type RosterProofWire } from "./rosterProof";
import {
  DEPOSIT_CLASS_BYTES,
  DEPOSIT_HEADER_BYTES,
  DEPOSIT_MAX_CLASSES,
  WIRE_AEAD_OVERHEAD_BYTES,
} from "./wireSizes.gen";
import {
  CryptoAuthenticationError,
  hkdfSha256,
  mlkem768DecapsulateWithSeed,
  mlkem768Encapsulate,
  mlkem768EncapsulateDerand,
  randomBytes,
  secretboxOpen,
  secretboxSeal,
  x25519PublicKey,
  x25519SharedSecret,
} from "@/data/crypto/core";

/**
 * 2: the sealed plaintext gained `tell` (below). No reader of version 1 is kept:
 * the cut-over is a namespace reset.
 */
export const DEPOSIT_WIRE_VERSION = 2;

/**
 * What the recipient's DEVICE may tell its person about this deposit, stated by
 * the sender INSIDE the seal.
 *
 * The server cannot read it. Until the iOS extension can drop a notification
 * (Apple's filtering entitlement), the sender also states outside the seal
 * whether the server should push (`urgent`, an interim), and
 * that bit is derived from this tell and nothing else (`urgentOf`), so the two
 * never disagree. A device that opens deposits fully before it notifies
 * (Android) needs nothing more. iOS shows an alert before the app can run; its
 * notification extension opens only this outer layer — no ratchet, no writes —
 * and reads here whether there is anything to show.
 *
 * A HINT, NEVER A FACT. The sender sets it and nothing binds it to the event
 * inside until the inner layers open. Nothing that stores, shows content or
 * changes state reads it: the pipeline judges the opened event, as before. A
 * sender who lies gets one notification for nothing, or a message told only
 * when the app opens.
 */
export const DEPOSIT_TELL = {
  NOTHING: 0x00,
  MESSAGE: 0x01,
  REQUEST: 0x02,
  ACCEPT: 0x03,
  /**
   * A message was pinned (a pin, never an unpin). `main` told the other person
   * of a pin ("A message was pinned"); the deposit restored it. A value of its own,
   * not MESSAGE: the device composes a different notification for it.
   */
  PIN: 0x04,
  /**
   * A group message that MENTIONS the recipient: a value of its
   * own so a muted group can still ring for it, as `main` did. Still a hint a
   * modified member can set (residual R-G6): the opened message decides on the
   * app's own teller, never this byte.
   */
  MENTION: 0x05,
  /** A group invitation: "Group invitation" on an iPhone, as `main`. */
  INVITATION: 0x06,
} as const;
export type DepositTell = (typeof DEPOSIT_TELL)[keyof typeof DEPOSIT_TELL];

const TELLS: ReadonlySet<number> = new Set(Object.values(DEPOSIT_TELL));

/** How a deposit's body is opened. Zero is never a kind; 0x01 is the retired bootstrap. */
export const DEPOSIT_KIND = {
  RATCHET: 0x02,
  CONFIRM: 0x03,
  HANDSHAKE: 0x04,
  /**
   * A message-domain handshake with a REPLY DOOR beside it: the first
   * deposit to a stranger, through an intro door or a QR door. The body is
   * `canonical(reply_door_token, envelope)`, the envelope a handshake (0x04).
   * The recipient holds no roster of the sender yet and must, before it can
   * judge the handshake (`authenticateInitiator`); the reply door is how it
   * reads one without an account relation, and how it answers.
   */
  INTRO_HANDSHAKE: 0x05,
  /**
   * A message-domain handshake with a ROSTER PROOF beside it: the first deposit
   * of a device the contact may not know yet, through a CONTACT door. The body is
   * `canonical(proof, envelope)`, the envelope a handshake (0x04), the proof this account's
   * roster chain segment (or the door to read it through, `rosterProof.ts`). The recipient
   * walks the proof under the account key it pinned BEFORE it judges the handshake: a full
   * recovery's new device can be judged with no door of the account left open.
   */
  ROSTER_HANDSHAKE: 0x06,
  CALL_RATCHET: 0x12,
  CALL_CONFIRM: 0x13,
  CALL_HANDSHAKE: 0x14,
  /**
   * A group content event: `canonical(group_payload, extensions)`.
   * The payload is the ONE ciphertext the author sealed under its sender chain
   * (`groupEnvelope.ts`, UTF-8 JSON); the extensions are the sealed layer's
   * slot (sender certificate bound to THIS recipient device, `sealed_at`),
   * which cannot live inside a ciphertext every member shares.
   */
  GROUP: 0x20,
  DECOY: 0x7f,
} as const;

/** The envelope kind byte the body of each pairwise kind must begin with. */
const ENVELOPE_OF_KIND: ReadonlyMap<number, number> = new Map([
  [DEPOSIT_KIND.RATCHET, ENVELOPE_RATCHET],
  [DEPOSIT_KIND.CONFIRM, ENVELOPE_CONFIRM],
  [DEPOSIT_KIND.HANDSHAKE, ENVELOPE_HANDSHAKE],
  [DEPOSIT_KIND.CALL_RATCHET, ENVELOPE_RATCHET],
  [DEPOSIT_KIND.CALL_CONFIRM, ENVELOPE_CONFIRM],
  [DEPOSIT_KIND.CALL_HANDSHAKE, ENVELOPE_HANDSHAKE],
]);

const LABEL_DEPOSIT = "anchat-deposit-v1";
const NONCE_BYTES = 24;
const MAILBOX_ID = /^[0-9a-f]{32}$/;
/** Header offsets (all big-endian). */
const OFF_SUITE = 1;
const OFF_KEY_ID = 2;
const OFF_EPH = OFF_KEY_ID + DELIVERY_KEY_ID_BYTES;
const OFF_MLKEM_CT = OFF_EPH + X25519_BYTES;
const OFF_NONCE = OFF_MLKEM_CT + MLKEM_CIPHERTEXT_BYTES;
if (OFF_NONCE + NONCE_BYTES !== DEPOSIT_HEADER_BYTES) {
  // The facts file and this layout are one number; a drift is a build error.
  throw new Error(
    `deposit: header is ${OFF_NONCE + NONCE_BYTES} bytes, wireSizes says ${DEPOSIT_HEADER_BYTES}`,
  );
}

export type DepositRefusal =
  | "DEPOSIT_MALFORMED"
  | "DEPOSIT_KEY_UNKNOWN"
  | "DEPOSIT_UNOPENABLE"
  | "DEPOSIT_KIND_UNKNOWN"
  | "DEPOSIT_TELL_UNKNOWN"
  | "DEPOSIT_KIND_MISMATCH"
  | "DEPOSIT_KIND_MISPLACED"
  | "DEPOSIT_HINT_MALFORMED";

/** A deposit refused, by name; `reason` refines `DEPOSIT_MALFORMED` (`size`, `version`). */
export class DepositError extends Error {
  readonly code: DepositRefusal;
  readonly reason?: string;
  constructor(code: DepositRefusal, message: string, reason?: string) {
    super(`deposit: ${message} [${code}${reason ? `:${reason}` : ""}]`);
    this.name = "DepositError";
    this.code = code;
    this.reason = reason;
  }
}

/** The plaintext's pad is not the one encoding of its data. */
export class DepositPadError extends Error {
  readonly reason: "pad-length" | "pad-not-zero" | "pad-class";
  constructor(reason: "pad-length" | "pad-not-zero" | "pad-class", message: string) {
    super(`deposit pad: ${message} [${reason}]`);
    this.name = "DepositPadError";
    this.reason = reason;
  }
}

/** A body too large for `DEPOSIT_MAX_CLASSES` classes: the sealer refuses it. */
export class DepositTooLargeError extends Error {
  constructor(bytes: number) {
    super(`deposit: ${bytes} bytes of plaintext do not fit ${DEPOSIT_MAX_CLASSES} classes`);
    this.name = "DepositTooLargeError";
  }
}

/** The plaintext bytes a deposit of `k` classes carries. */
export function depositPlaintextBytes(k: number, classBytes = DEPOSIT_CLASS_BYTES): number {
  return k * classBytes - DEPOSIT_HEADER_BYTES - WIRE_AEAD_OVERHEAD_BYTES;
}

/** The smallest `k` whose plaintext holds `4 + dataBytes`, or null past `DEPOSIT_MAX_CLASSES`. */
export function depositClassesFor(
  dataBytes: number,
  classBytes = DEPOSIT_CLASS_BYTES,
): number | null {
  for (let k = 1; k <= DEPOSIT_MAX_CLASSES; k++) {
    if (4 + dataBytes <= depositPlaintextBytes(k, classBytes)) return k;
  }
  return null;
}

function requireMailboxId(mailboxId: string): void {
  if (!MAILBOX_ID.test(mailboxId)) {
    throw new Error("deposit: mailbox_id is 32 lowercase hex characters");
  }
}

/** `tell` is one of the known values, and a decoy tells nothing. */
function requireTell(kind: number, tell: number): void {
  if (!TELLS.has(tell)) {
    throw new DepositError("DEPOSIT_TELL_UNKNOWN", `tell 0x${tell.toString(16).padStart(2, "0")}`);
  }
  if (kind === DEPOSIT_KIND.DECOY && tell !== DEPOSIT_TELL.NOTHING) {
    throw new DepositError("DEPOSIT_TELL_UNKNOWN", "a decoy tells nothing");
  }
}

/** The hint and the body, judged by the rules of their kind. */
function requireHint(
  kind: number,
  senderUserId: string,
  senderDeviceId: string,
  body: Uint8Array,
): void {
  if (kind === DEPOSIT_KIND.DECOY) {
    if (senderUserId !== "" || senderDeviceId !== "" || body.length !== 0) {
      throw new DepositError(
        "DEPOSIT_HINT_MALFORMED",
        "a decoy names no sender and carries no body",
      );
    }
    return;
  }
  if (kind === DEPOSIT_KIND.INTRO_HANDSHAKE) {
    requireSender(senderUserId, senderDeviceId, body);
    readIntroHandshakeBody(body);
    return;
  }
  if (kind === DEPOSIT_KIND.GROUP) {
    requireSender(senderUserId, senderDeviceId, body);
    readGroupDepositBody(body);
    return;
  }
  if (kind === DEPOSIT_KIND.ROSTER_HANDSHAKE) {
    requireSender(senderUserId, senderDeviceId, body);
    readRosterHandshakeBody(body);
    return;
  }
  const envelope = ENVELOPE_OF_KIND.get(kind);
  if (envelope === undefined) {
    throw new DepositError("DEPOSIT_KIND_UNKNOWN", `kind 0x${kind.toString(16).padStart(2, "0")}`);
  }
  requireSender(senderUserId, senderDeviceId, body);
  if (body[0] !== envelope) {
    throw new DepositError(
      "DEPOSIT_KIND_MISMATCH",
      `kind 0x${kind.toString(16)} carries envelope ${body[0]}`,
    );
  }
}

function requireSender(senderUserId: string, senderDeviceId: string, body: Uint8Array): void {
  if (!isUserId(senderUserId) || !isDeviceId(senderDeviceId) || body.length === 0) {
    throw new DepositError(
      "DEPOSIT_HINT_MALFORMED",
      "the hint is not a user id, a device id and a body",
    );
  }
}

/**
 * An Orama capability token as the gateway mints it: `base64url(claims)` "."
 * `base64url(mac)`, at most 2048 characters (`maxTokenLength`, Orama
 * `capability.go`). Read here only for its shape: the token is the recipient's
 * to present, and the gateway is what judges it.
 */
const DOOR_TOKEN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const DOOR_TOKEN_MAX = 2048;

/** What an intro handshake carries: the door to answer through, and the handshake. */
export interface IntroHandshakeBody {
  replyDoorToken: string;
  envelope: Uint8Array;
}

/**
 * The body of a `0x05` deposit, read exactly: two canonical fields, a door token
 * of the gateway's shape and a handshake envelope. Anything else is
 * `DEPOSIT_HINT_MALFORMED` (a token that is not one, a third field) or
 * `DEPOSIT_KIND_MISMATCH` (an envelope that is not a handshake), the names the
 * other kinds' bodies are refused by.
 */
export function readIntroHandshakeBody(body: Uint8Array): IntroHandshakeBody {
  let fields: Uint8Array[];
  try {
    fields = parseCanonical(body);
  } catch (err) {
    throw new DepositError("DEPOSIT_HINT_MALFORMED", (err as Error).message);
  }
  if (fields.length !== 2) {
    throw new DepositError(
      "DEPOSIT_HINT_MALFORMED",
      `an intro handshake holds ${fields.length} fields, not a reply door and an envelope`,
    );
  }
  let replyDoorToken: string;
  try {
    replyDoorToken = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(fields[0]);
  } catch {
    throw new DepositError("DEPOSIT_HINT_MALFORMED", "the reply door is not text");
  }
  if (replyDoorToken.length > DOOR_TOKEN_MAX || !DOOR_TOKEN.test(replyDoorToken)) {
    throw new DepositError("DEPOSIT_HINT_MALFORMED", "the reply door is not a door token");
  }
  const envelope = fields[1];
  if (envelope.length === 0 || envelope[0] !== ENVELOPE_HANDSHAKE) {
    throw new DepositError(
      "DEPOSIT_KIND_MISMATCH",
      `an intro handshake carries envelope ${envelope.length === 0 ? "none" : envelope[0]}`,
    );
  }
  return { replyDoorToken, envelope };
}

/** What a `0x06` deposit carries: the roster proof (its shape read), and the handshake. */
export interface RosterHandshakeBody {
  proof: RosterProofWire;
  envelope: Uint8Array;
}

/**
 * The body of a `0x06` deposit, read exactly: two canonical fields, a roster proof of its
 * shape (`readRosterProof`: the label, a known form, 1-64 links or one door token) and a
 * handshake envelope. Anything else is `DEPOSIT_HINT_MALFORMED` or, for an envelope that is
 * not a handshake, `DEPOSIT_KIND_MISMATCH` — the names every other kind is refused by. The
 * links themselves are parsed and judged after the outer open (`proofLinks`, the chain rule).
 */
export function readRosterHandshakeBody(body: Uint8Array): RosterHandshakeBody {
  let fields: Uint8Array[];
  try {
    fields = parseCanonical(body);
  } catch (err) {
    throw new DepositError("DEPOSIT_HINT_MALFORMED", (err as Error).message);
  }
  if (fields.length !== 2) {
    throw new DepositError(
      "DEPOSIT_HINT_MALFORMED",
      `a roster handshake holds ${fields.length} fields, not a proof and an envelope`,
    );
  }
  let proof: RosterProofWire;
  try {
    proof = readRosterProof(fields[0]);
  } catch (err) {
    if (!(err instanceof RosterProofShapeError)) throw err;
    throw new DepositError("DEPOSIT_HINT_MALFORMED", err.message);
  }
  const envelope = fields[1];
  if (envelope.length === 0 || envelope[0] !== ENVELOPE_HANDSHAKE) {
    throw new DepositError(
      "DEPOSIT_KIND_MISMATCH",
      `a roster handshake carries envelope ${envelope.length === 0 ? "none" : envelope[0]}`,
    );
  }
  return { proof, envelope };
}

/** The body of a `0x06` deposit: the proof beside the handshake envelope. */
export function rosterHandshakeBody(proof: Uint8Array, envelope: Uint8Array): Uint8Array {
  const body = canonicalBytes([proof, envelope]);
  // The sealer refuses what the opener would: one rule, read on both sides.
  readRosterHandshakeBody(body);
  return body;
}

/**
 * Whether a deposit of `body` from this sender fits `DEPOSIT_MAX_CLASSES` classes: the sealer's
 * own arithmetic (`D = kind ‖ canonical(sender, device, body, tell)`), asked before a seal that
 * has a smaller form to fall back on (a roster proof's door, `rosterProof.ts`).
 */
export function depositFits(
  senderUserId: string,
  senderDeviceId: string,
  body: Uint8Array,
): boolean {
  const framed = canonicalBytes([senderUserId, senderDeviceId, body, Uint8Array.of(0)]);
  return depositClassesFor(1 + framed.length) !== null;
}

/** What a `0x20` deposit carries: the group ciphertext payload and the extension slot beside it. */
export interface GroupDepositBody {
  /** `encodeGroupPayload`'s UTF-8 JSON, exactly as the author sealed it. */
  payload: Uint8Array;
  /** The sealed layer's extension slot (`sealedLayer.ts`): certificate and `sealed_at`. */
  extensions: Uint8Array;
}

/**
 * The body of a `0x20` deposit, read exactly: two canonical fields, a payload
 * that is a JSON object and the extension slot. Anything else is
 * `DEPOSIT_HINT_MALFORMED` (a third field, no payload) or `DEPOSIT_KIND_MISMATCH`
 * (a payload that is not a group payload), the names every other kind uses.
 */
export function readGroupDepositBody(body: Uint8Array): GroupDepositBody {
  let fields: Uint8Array[];
  try {
    fields = parseCanonical(body);
  } catch (err) {
    throw new DepositError("DEPOSIT_HINT_MALFORMED", (err as Error).message);
  }
  if (fields.length !== 2) {
    throw new DepositError(
      "DEPOSIT_HINT_MALFORMED",
      `a group deposit holds ${fields.length} fields, not a payload and extensions`,
    );
  }
  const [payload, extensions] = fields;
  if (payload.length === 0) {
    throw new DepositError("DEPOSIT_HINT_MALFORMED", "a group deposit carries no payload");
  }
  if (payload[0] !== 0x7b) {
    throw new DepositError(
      "DEPOSIT_KIND_MISMATCH",
      "a group deposit's payload is not a JSON object",
    );
  }
  return { payload, extensions };
}

/** The body of a `0x20` deposit; the sealer refuses what the opener would. */
export function groupDepositBody(payload: Uint8Array, extensions: Uint8Array): Uint8Array {
  const body = canonicalBytes([payload, extensions]);
  readGroupDepositBody(body);
  return body;
}

/** The body of a `0x05` deposit: the reply door's token beside the handshake envelope. */
export function introHandshakeBody(replyDoorToken: string, envelope: Uint8Array): Uint8Array {
  const body = canonicalBytes([replyDoorToken, envelope]);
  // The sealer refuses what the opener would: one rule, read on both sides.
  readIntroHandshakeBody(body);
  return body;
}

/**
 * The events an intro handshake may carry: a request (through an
 * intro door or a QR door), and the door hand-over an unblock sends through the
 * blocked party's intro door when no contact door of theirs is open.
 */
/**
 * `profile.grant` rides the request it belongs to: it is how the asked
 * person sees who is asking. It was left out of
 * this set, and every request arrived with no name and no avatar (`mailbox.event_dropped` `DEPOSIT_KIND_MISPLACED` `profile.grant`).
 */
/**
 * `dm.cancel` is the requester's close of its own unanswered request: while
 * the request stands the door it went through is the only one the requester holds, so the cancel
 * goes through it too. Left out, the cancel had no door, was refused `no-contact-door` while the
 * person saw it cancelled, and the asked phone kept the request. The receiver
 * takes it only for the request it holds from that sender (`applyIncomingCancel`).
 */
const INTRO_HANDSHAKE_EVENTS: ReadonlySet<string> = new Set([
  "dm.request",
  "dm.cancel",
  "door.handover",
  "profile.grant",
]);
/**
 * Whether an event may go as an intro handshake (`0x05`), i.e. through a door that asks
 * a first contact: what `requireDepositPlacement` accepts there. The sender reads it
 * before it takes such a door (DepositScheduler), so nothing else is sent through one.
 */
export function isIntroHandshakeEvent(eventType: string): boolean {
  return INTRO_HANDSHAKE_EVENTS.has(eventType);
}

/** The events that come ONLY as an intro handshake: a request has no door of its own yet. */
const ONLY_AS_INTRO_HANDSHAKE: ReadonlySet<string> = new Set(["dm.request"]);

/**
 * Whether the event an opened deposit carried came in the kind it must. The opener cannot see the door a deposit came through — the
 * server tells nobody — so the rule is judged on what the deposit proves:
 * a `0x05` carries a first contact's event and nothing else (a stranger's
 * reply door is no way to slip a message past a contact's checks), and a
 * request comes as a `0x05` or not at all. Refused `DEPOSIT_KIND_MISPLACED`
 * AFTER the open: the session has stepped, and the event is dropped.
 */
const GROUP_CONTENT: ReadonlySet<string> = new Set(GROUP_CONTENT_EVENT_TYPES);

export function requireDepositPlacement(kind: number, eventType: string): void {
  // A group's content comes as 0x20 and nothing else does: a pairwise ratchet
  // carrying one is a member claiming a group's voice without its chain.
  if ((kind === DEPOSIT_KIND.GROUP) !== GROUP_CONTENT.has(eventType)) {
    throw new DepositError(
      "DEPOSIT_KIND_MISPLACED",
      `${eventType} came as kind 0x${kind.toString(16).padStart(2, "0")}`,
    );
  }
  if (kind === DEPOSIT_KIND.INTRO_HANDSHAKE) {
    if (!INTRO_HANDSHAKE_EVENTS.has(eventType)) {
      throw new DepositError(
        "DEPOSIT_KIND_MISPLACED",
        `an intro handshake carries ${eventType}, which is no first contact's event`,
      );
    }
    return;
  }
  if (ONLY_AS_INTRO_HANDSHAKE.has(eventType)) {
    throw new DepositError(
      "DEPOSIT_KIND_MISPLACED",
      `${eventType} came as kind 0x${kind.toString(16).padStart(2, "0")}, not as an intro handshake`,
    );
  }
}

/** The kind of door a deposit came through, as `mailbox.pull` states it. */
export type DoorKind = "contact" | "intro" | "qr";

/**
 * Whether a deposit's kind fits the door it came through: a first contact
 * (0x05) comes only through an intro door (paid with an
 * intro token) or a QR door (none), and those doors carry nothing else. A 0x05
 * through a contact door is a contact pretending to be a stranger, and anything
 * else through a stranger's door is no first contact. Judged on the outer kind,
 * BEFORE the session opens: a misplaced deposit steps nothing.
 */
export function requireDoorPlacement(kind: number, doorKind: DoorKind): void {
  const firstContact = kind === DEPOSIT_KIND.INTRO_HANDSHAKE;
  const strangersDoor = doorKind === "intro" || doorKind === "qr";
  if (firstContact !== strangersDoor) {
    throw new DepositError(
      "DEPOSIT_KIND_MISPLACED",
      `kind 0x${kind.toString(16).padStart(2, "0")} through a ${doorKind} door`,
    );
  }
}

function isAllZero(bytes: Uint8Array): boolean {
  let acc = 0;
  for (const b of bytes) acc |= b;
  return acc === 0;
}

interface KdfInput {
  suite: number;
  keyId: Uint8Array;
  ephPub: Uint8Array;
  mlkemCt: Uint8Array;
  mailboxId: string;
  recipientX25519Pub: Uint8Array;
  recipientMlkemPub: Uint8Array;
  xSs: Uint8Array;
  mSs: Uint8Array;
}

/** The HKDF `info` (exported for the vectors: the bytes every implementation must agree on). */
export function depositInfo(input: Omit<KdfInput, "xSs" | "mSs">): Uint8Array {
  return canonicalBytes([
    LABEL_DEPOSIT,
    input.suite,
    DEPOSIT_WIRE_VERSION,
    input.keyId,
    input.ephPub,
    input.mlkemCt,
    input.mailboxId,
    input.recipientX25519Pub,
    input.recipientMlkemPub,
  ]);
}

function depositKey(input: KdfInput): Uint8Array {
  return hkdfSha256(
    canonicalBytes([input.xSs, input.mSs]),
    new Uint8Array(0),
    depositInfo(input),
    32,
  );
}

export interface SealDepositInput {
  /** The suite of the recipient's credential. */
  suite: number;
  mailboxId: string;
  recipient: { x25519Pub: Uint8Array; mlkemPub: Uint8Array; deliveryKeysHash: Uint8Array };
  kind: number;
  senderUserId: string;
  senderDeviceId: string;
  body: Uint8Array;
  /** What the recipient's device may tell its person (`DEPOSIT_TELL`). */
  tell: DepositTell;
}

/** The randomness of one seal: drawn by `sealDeposit`, supplied by the vectors. */
export interface DepositRandomness {
  ephX25519Secret: Uint8Array;
  /** ML-KEM encapsulation randomness, 32 bytes; null draws it in the core. */
  mlkemEncapsM: Uint8Array | null;
  nonce: Uint8Array;
}

/** Seal one deposit to a recipient device's delivery key. */
export function sealDeposit(input: SealDepositInput): Uint8Array {
  return sealDepositWith(input, {
    ephX25519Secret: randomBytes(X25519_BYTES),
    mlkemEncapsM: null,
    nonce: randomBytes(NONCE_BYTES),
  });
}

/** `sealDeposit` with its randomness supplied. Known-answer tests only. */
export function sealDepositWith(input: SealDepositInput, rnd: DepositRandomness): Uint8Array {
  requireMailboxId(input.mailboxId);
  const suite = suiteByte(input.suite);
  requireHint(input.kind, input.senderUserId, input.senderDeviceId, input.body);
  requireTell(input.kind, input.tell);
  const { recipient } = input;
  // The keys served beside a credential are believed only as the commitment it
  // carries: a seal to keys the account did not sign for is refused by name.
  requireDeliveryKeysMatch(
    recipient.deliveryKeysHash,
    suite,
    recipient.x25519Pub,
    recipient.mlkemPub,
    "deposit recipient",
  );
  const keyId = recipient.deliveryKeysHash.slice(0, DELIVERY_KEY_ID_BYTES);

  // D = kind(1) ‖ canonical(sender_user_id, sender_device_id, body, tell(1)).
  const framed = canonicalBytes([
    input.senderUserId,
    input.senderDeviceId,
    input.body,
    Uint8Array.of(input.tell),
  ]);
  const d = new Uint8Array(1 + framed.length);
  d[0] = input.kind;
  d.set(framed, 1);
  const k = depositClassesFor(d.length);
  if (k === null) throw new DepositTooLargeError(d.length);
  const plaintext = new Uint8Array(depositPlaintextBytes(k));
  new DataView(plaintext.buffer).setUint32(0, d.length);
  plaintext.set(d, 4);

  if (rnd.ephX25519Secret.length !== X25519_BYTES || rnd.nonce.length !== NONCE_BYTES) {
    throw new Error("deposit: ephemeral secret or nonce of the wrong length");
  }
  const ephPub = x25519PublicKey(rnd.ephX25519Secret);
  const xSs = x25519SharedSecret(rnd.ephX25519Secret, recipient.x25519Pub);
  if (isAllZero(xSs)) {
    throw new DeliveryKeyError(
      "degenerate",
      "the X25519 exchange with the recipient key is all zeros",
    );
  }
  const encaps = rnd.mlkemEncapsM
    ? mlkem768EncapsulateDerand(recipient.mlkemPub, rnd.mlkemEncapsM)
    : mlkem768Encapsulate(recipient.mlkemPub);
  const key = depositKey({
    suite,
    keyId,
    ephPub,
    mlkemCt: encaps.cipherText,
    mailboxId: input.mailboxId,
    recipientX25519Pub: recipient.x25519Pub,
    recipientMlkemPub: recipient.mlkemPub,
    xSs,
    mSs: encaps.sharedSecret,
  });
  const box = secretboxSeal(key, rnd.nonce, plaintext);

  const out = new Uint8Array(DEPOSIT_HEADER_BYTES + box.length);
  out[0] = DEPOSIT_WIRE_VERSION;
  out[OFF_SUITE] = suite;
  out.set(keyId, OFF_KEY_ID);
  out.set(ephPub, OFF_EPH);
  out.set(encaps.cipherText, OFF_MLKEM_CT);
  out.set(rnd.nonce, OFF_NONCE);
  out.set(box, DEPOSIT_HEADER_BYTES);
  if (out.length !== k * DEPOSIT_CLASS_BYTES) {
    throw new Error(`deposit: sealed ${out.length} bytes, not ${k} classes`);
  }
  return out;
}

/**
 * The framing the server checks too (`oh.CheckDepositFraming`), with the same
 * names: the size a whole number of classes within the bound, the version, a
 * suite this build reads (`MissingSuiteError`, `UnsupportedSuiteError`).
 * Answers `k`.
 */
export function checkDepositFraming(deposit: Uint8Array): number {
  const k = deposit.length / DEPOSIT_CLASS_BYTES;
  if (!Number.isInteger(k) || k < 1 || k > DEPOSIT_MAX_CLASSES) {
    throw new DepositError(
      "DEPOSIT_MALFORMED",
      `${deposit.length} bytes is not a whole number of classes`,
      "size",
    );
  }
  if (deposit[0] !== DEPOSIT_WIRE_VERSION) {
    throw new DepositError("DEPOSIT_MALFORMED", `wire version ${deposit[0]}`, "version");
  }
  requireKnownSuite(deposit[OFF_SUITE], "deposit");
  return k;
}

export interface OpenedDeposit {
  kind: number;
  /** UNTRUSTED until the envelope opens under this session and the certificate agrees. */
  senderUserId: string;
  senderDeviceId: string;
  body: Uint8Array;
  /** The sender's hint of what to tell (`DEPOSIT_TELL`). UNTRUSTED, and it stays so. */
  tell: DepositTell;
}

function keyFor(keyId: Uint8Array, keys: DeliveryKeyRing): DeliveryKeyPair | null {
  for (const pair of [keys.current, keys.previous]) {
    if (!pair) continue;
    let diff = 0;
    for (let i = 0; i < DELIVERY_KEY_ID_BYTES; i++) diff |= pair.keyId[i] ^ keyId[i];
    if (diff === 0) return pair;
  }
  return null;
}

/**
 * Open a deposit with this device's delivery keys, in order: framing → the key
 * its id names (current or previous) → the box → the pad → the kind and hint.
 * Each refusal by name (`DepositError`, `DepositPadError`, the suite errors).
 */
export function openDeposit(
  deposit: Uint8Array,
  mailboxId: string,
  keys: DeliveryKeyRing,
): OpenedDeposit {
  requireMailboxId(mailboxId);
  const k = checkDepositFraming(deposit);
  const suite = deposit[OFF_SUITE];
  const keyId = deposit.slice(OFF_KEY_ID, OFF_EPH);
  const pair = keyFor(keyId, keys);
  if (!pair)
    throw new DepositError(
      "DEPOSIT_KEY_UNKNOWN",
      "sealed to a delivery key this device does not hold",
    );

  const ephPub = deposit.slice(OFF_EPH, OFF_MLKEM_CT);
  const mlkemCt = deposit.slice(OFF_MLKEM_CT, OFF_NONCE);
  const nonce = deposit.slice(OFF_NONCE, DEPOSIT_HEADER_BYTES);
  const xSs = x25519SharedSecret(pair.x25519Secret, ephPub);
  // A low-order ephemeral key nulls the classical half: refused as unopenable,
  // the name every deposit nobody can open gets.
  if (isAllZero(xSs)) throw new DepositError("DEPOSIT_UNOPENABLE", "degenerate ephemeral key");
  const key = depositKey({
    suite,
    keyId,
    ephPub,
    mlkemCt,
    mailboxId,
    recipientX25519Pub: pair.x25519Pub,
    recipientMlkemPub: pair.mlkemPub,
    xSs,
    mSs: mlkem768DecapsulateWithSeed(mlkemCt, pair.mlkemSeed),
  });
  let plaintext: Uint8Array;
  try {
    plaintext = secretboxOpen(key, nonce, deposit.subarray(DEPOSIT_HEADER_BYTES));
  } catch (err) {
    if (err instanceof CryptoAuthenticationError) {
      throw new DepositError("DEPOSIT_UNOPENABLE", "the box does not open");
    }
    throw err;
  }
  return readPlaintext(plaintext, k);
}

function readPlaintext(plaintext: Uint8Array, k: number): OpenedDeposit {
  const view = new DataView(plaintext.buffer, plaintext.byteOffset, plaintext.byteLength);
  const length = view.getUint32(0);
  if (length > plaintext.length - 4) {
    throw new DepositPadError(
      "pad-length",
      `announces ${length} bytes, holds ${plaintext.length - 4}`,
    );
  }
  for (let i = 4 + length; i < plaintext.length; i++) {
    if (plaintext[i] !== 0)
      throw new DepositPadError("pad-not-zero", `byte ${i} of the pad is not zero`);
  }
  if (depositClassesFor(length) !== k) {
    throw new DepositPadError("pad-class", `${length} bytes of data fit fewer than ${k} classes`);
  }
  if (length < 1) throw new DepositError("DEPOSIT_KIND_UNKNOWN", "no kind");
  const kind = plaintext[4];
  if (
    kind !== DEPOSIT_KIND.DECOY &&
    kind !== DEPOSIT_KIND.INTRO_HANDSHAKE &&
    kind !== DEPOSIT_KIND.ROSTER_HANDSHAKE &&
    kind !== DEPOSIT_KIND.GROUP &&
    !ENVELOPE_OF_KIND.has(kind)
  ) {
    throw new DepositError("DEPOSIT_KIND_UNKNOWN", `kind 0x${kind.toString(16).padStart(2, "0")}`);
  }
  let fields: Uint8Array[];
  try {
    fields = parseCanonical(plaintext.subarray(5, 4 + length));
  } catch (err) {
    throw new DepositError("DEPOSIT_HINT_MALFORMED", (err as Error).message);
  }
  if (fields.length !== 4) {
    throw new DepositError(
      "DEPOSIT_HINT_MALFORMED",
      `${fields.length} fields, not sender, device, body and tell`,
    );
  }
  if (fields[3].length !== 1) {
    throw new DepositError("DEPOSIT_TELL_UNKNOWN", `${fields[3].length} bytes of tell`);
  }
  const tell = fields[3][0];
  // ignoreBOM: a leading byte-order mark stays in the string, as the bytes say. The default
  // strips it, which would read two byte strings as one id.
  const dec = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let senderUserId: string;
  let senderDeviceId: string;
  try {
    senderUserId = dec.decode(fields[0]);
    senderDeviceId = dec.decode(fields[1]);
  } catch {
    throw new DepositError("DEPOSIT_HINT_MALFORMED", "the hint is not text");
  }
  requireHint(kind, senderUserId, senderDeviceId, fields[2]);
  requireTell(kind, tell);
  return { kind, senderUserId, senderDeviceId, body: fields[2], tell: tell as DepositTell };
}
