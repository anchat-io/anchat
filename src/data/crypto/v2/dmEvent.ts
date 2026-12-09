/**
 * The DM event catalogue: what a deposit between the two parties
 * of a direct conversation — or between the devices of one account — says.
 *
 * THE LABEL IS THE MEANING
 *
 * A deposit's kind says how its body is opened, never what it means. What it
 * means is the label of the plaintext inside the ratchet seal, as it is
 * for every message-domain payload: a reader checks the label
 * before it parses anything else, so a payload sealed for one purpose cannot
 * be read as another.
 *
 *   - CONTENT events ride the bound message body (`boundPlaintext.ts`), label
 *     `anchat-message-body-v2`: `message.new` is a body sealed for the purpose
 *     "message", `message.edited` one sealed for "edit", a resend one sealed
 *     for "resend-*". The body carries the author's position (`messageBody.ts`
 *     `position`), inside the seal.
 *   - CONTROL events are labelled plaintexts at the suite's control size
 *     (`sealLabelled`). The formats that already exist keep their labels (the
 *     profile mail, the session confirm); every other control has its own
 *     `anchat-dm-<type>-v1` label and a JSON payload naming its `event_id` and,
 *     where it has one, its `conversation_id`.
 *
 * ONE FORM FOR THE SCHEDULER, ONE FOR THE WIRE
 *
 * A planner hands the scheduler the plaintext exactly as `encodeBoundBody` /
 * `sealLabelled` make it: padded, with an EMPTY extension slot. The sender
 * certificate is per recipient device and `sealed_at` is the moment of the
 * seal, so they cannot exist at the plan step; `withSenderExtensions`
 * puts them in at the seal, and the result is the same bytes a sealer that had
 * known them from the start would have made.
 *
 * THE SUITE IS THE SEAL'S TOO ("a mixed pair"). A labelled
 * plaintext names the suite of the session it is sealed in, and which session
 * that is — a suite-1 or a suite-2 one — is known only at the seal, per device.
 * So a planner writes the plan form under `DM_EVENT_SUITE` and the seal names its
 * session's suite in its place (`withSenderExtensions`), as it puts in the
 * certificate: the bytes a sealer that had known its session from the start
 * would have made. The reader compares the suite with the session that opened it
 * (`readDmEvent`'s `sessionSuite`).
 *
 * This module owns the bodies of the content plane's events — message,
 * edit, delete, reaction, pin, receipt (package C2). The relation and account
 * events are framed here (their label, their `event_id`, who may send them)
 * and their fields are read by their own appliers.
 */

import { canonicalBytes, parseCanonical } from "./canonical";
import {
  CURRENT_SUITE,
  requireSessionSuite,
  sessionSuiteByte,
  suiteSpec,
  UnsupportedSuiteError,
} from "./cipherSuite";
import {
  decodeBoundBody,
  encodeBoundBody,
  isContentProfileLabel,
  isUnreadableByThisBuild,
  LABEL_CALL_FRAME,
  LABEL_MESSAGE_BODY,
  LABEL_SESSION_CONFIRM,
  sealableControlCapacity,
  sealLabelled,
  type BoundBody,
  type BoundFields,
} from "./boundPlaintext";
import { isAuthorPosition, type MessageBody } from "./messageBody";
import { readGroupControl, GroupEventError, type GroupControlEventType } from "./groupEvent";
import { ControlTooLargeError, controlProfile, type PaddingProfile } from "./padding";
import { requireDmControlFieldBounds } from "./dmControlBounds";
import {
  openControlLayerWithExtensions,
  sealLayer,
  type OpenedExtensions,
  type SealedExtensions,
} from "./sealedLayer";
import { toHex } from "../utils/encoding";
import type { DmEventType } from "@/infrastructure/delivery/interfaces";
import { randomBytes } from "@/data/crypto/core";

/**
 * Every event a DM deposit can carry, by name. The TYPE is the
 * transport's (`DmEventType`); this list is held equal to it below, so the
 * catalogue cannot lose or invent a name.
 */
export const DM_EVENT_TYPES = [
  "message.new",
  "message.edited",
  "message.deleted",
  "reaction.set",
  "pin.set",
  "receipt",
  "dm.request",
  "dm.accept",
  "dm.close",
  "dm.cancel",
  "door.handover",
  "privacy.exempt",
  "profile.grant",
  "profile.want",
  "profile.changed",
  "profile.keys",
  "session.confirm",
  "retry.request",
  "retry.resend",
  "retry.decline",
  "tier.changed",
  "account.vanishing",
  "wallets.want",
  "wallets",
  "handover.taken",
  "handover.groups",
  "archive.keys",
  "attachment.caps-want",
  "attachment.caps",
  "calls.seen",
  "call.ring-word",
] as const satisfies readonly DmEventType[];

// Both ways: every name of the transport's type is in the list.
type MissingFromList = Exclude<DmEventType, (typeof DM_EVENT_TYPES)[number]>;
const everyTypeListed: MissingFromList extends never ? true : never = true;
void everyTypeListed;

export type { DmEventType };

/** The events of the content plane, whose bodies this module reads. */
export type DmContentEventType =
  "message.new" | "message.edited" | "message.deleted" | "reaction.set" | "pin.set" | "receipt";

/**
 * Who may send an event, checked against the sender the certificate PROVED,
 * never the hint:
 *
 *   - `either-party`: this account (an own device's copy) or the conversation's peer;
 *   - `author`: whoever wrote the message the event is about;
 *   - `own-devices`: this account only;
 *   - `contact`: another account this device holds as a contact;
 *   - `requested-party`: the account this device asked (its request is out);
 *   - `anyone`: the event that starts a relation (it comes through an intro or QR door);
 *   - `session-peer`: the peer of the session it confirms (kind 0x03, checked by the pipeline);
 *   - `message-party`: a party of the message it names;
 *   - `contact-or-own`: a contact (a co-member included) or this account's own device.
 */
export type DmSenderRule =
  | "either-party"
  | "author"
  | "own-devices"
  | "contact"
  | "requested-party"
  | "anyone"
  | "session-peer"
  | "message-party"
  | "contact-or-own";

export const DM_EVENT_SENDERS: Readonly<Record<DmEventType, DmSenderRule>> = {
  "message.new": "either-party",
  "message.edited": "author",
  "message.deleted": "author",
  "reaction.set": "either-party",
  "pin.set": "either-party",
  receipt: "either-party",
  "dm.request": "anyone",
  "dm.accept": "requested-party",
  "dm.close": "either-party",
  // The requester or its own device; the applier holds it to the request held.
  "dm.cancel": "either-party",
  "door.handover": "contact",
  "privacy.exempt": "contact",
  "profile.grant": "contact",
  "profile.want": "contact",
  "profile.changed": "contact",
  "profile.keys": "own-devices",
  "session.confirm": "session-peer",
  "retry.request": "message-party",
  "retry.resend": "message-party",
  "retry.decline": "message-party",
  "tier.changed": "contact",
  "account.vanishing": "contact",
  "wallets.want": "contact",
  wallets: "contact",
  // An own device's word that it took a new device's ask up: this account only.
  "handover.taken": "own-devices",
  // An own device's hand-over to a device added to the account: this account only.
  "handover.groups": "own-devices",
  // A part of the account's history keys for a device added to it: this account only.
  "archive.keys": "own-devices",
  // Who holds the file asks its author (a contact, a co-member, or an own
  // device that came later); the author's device answers. The applier checks the
  // message's own author and conversation besides.
  "attachment.caps-want": "contact-or-own",
  "attachment.caps": "contact-or-own",
  // The account's missed calls seen on one of its devices: this account only.
  "calls.seen": "own-devices",
  // A ring another device of the account answered or declined: this account only.
  "call.ring-word": "own-devices",
};

/**
 * The control event that keeps the label its format already had: the session
 * confirm, a labelled plaintext in the sealed layer already. Its payload is
 * unchanged; only the road it travels is.
 */
const EXISTING_LABELS: ReadonlyMap<string, DmEventType> = new Map<string, DmEventType>([
  [LABEL_SESSION_CONFIRM, "session.confirm"],
]);

/**
 * The controls whose payload is a format of its own, signed or framed
 * elsewhere (the profile mail, `profileGrant.ts`; the signed retry request,
 * `retryRequest.ts`): carried as bytes under their DM label, beside the
 * event's id and conversation, and read by their owner's decoder. Their bytes
 * are not a sealed layer, so they cannot travel as they are.
 */
const BYTE_PAYLOAD_TYPES: ReadonlySet<DmEventType> = new Set<DmEventType>([
  "profile.grant",
  "profile.want",
  "profile.changed",
  "profile.keys",
  "retry.request",
  // A part of the history keys, its own format (`archiveKeyPackage.ts`).
  "archive.keys",
]);

/** The events whose label is the message body's (the purpose inside tells them apart). */
const BODY_EVENTS: ReadonlySet<DmEventType> = new Set<DmEventType>([
  "message.new",
  "message.edited",
  "retry.resend",
]);

/** The label of a control event that has no earlier format: one per type. */
export function dmControlLabel(type: DmEventType): string {
  if (BODY_EVENTS.has(type)) {
    throw new DmEventError("DM_EVENT_MALFORMED", `${type} is a message body, not a control`);
  }
  for (const [label, t] of EXISTING_LABELS) if (t === type) return label;
  return `anchat-dm-${type}-v1`;
}

const NEW_LABELS: ReadonlyMap<string, DmEventType> = new Map(
  DM_EVENT_TYPES.filter(t => !BODY_EVENTS.has(t) && ![...EXISTING_LABELS.values()].includes(t)).map(
    t => [`anchat-dm-${t}-v1`, t] as const,
  ),
);

export type DmEventRefusal =
  | "DM_EVENT_MALFORMED"
  | "DM_EVENT_UNKNOWN_LABEL"
  /** The suite the plaintext names is not the suite of the session that opened it. */
  | "DM_EVENT_SUITE_MISMATCH"
  | "DM_EVENT_NOT_PERMITTED"
  | "DM_UNKNOWN_CONVERSATION"
  | "POSITION_AHEAD";

/** A DM event refused, by name. Every refusal drops the event and is logged. */
export class DmEventError extends Error {
  readonly code: DmEventRefusal;
  constructor(code: DmEventRefusal, message: string) {
    super(`dm event: ${message} [${code}]`);
    this.name = "DmEventError";
    this.code = code;
  }
}

const dec = new TextDecoder("utf-8", { fatal: true });
const EVENT_ID = /^[0-9a-f]{32}$/;

/** A fresh control event id: 128 random bits, hex. Never a clock. */
export function mintDmEventId(): string {
  return toHex(randomBytes(16));
}

// ── The layer: the form a planner hands over, and the form the wire carries ──

/**
 * The padding profile of a labelled content, read from its own label and the
 * suite beside it: a message body (and a call frame) is content-padded, every
 * other control at its suite's control size. ONE function, read by the
 * re-layering and by the reader, so they cannot disagree.
 */
function profileOfContent(content: Uint8Array): PaddingProfile {
  const f = fields(content);
  if (f.length < 2) throw new DmEventError("DM_EVENT_MALFORMED", "no label and suite");
  const label = text(f[0], "label");
  if (isContentProfileLabel(label)) return "content";
  const suite = requireSessionSuite(decimal(text(f[1], "suite"), "suite"), label);
  const spec = suiteSpec(suite);
  if (!spec) throw new UnsupportedSuiteError(suite, label);
  return controlProfile(spec.controlBytes);
}

/** The labelled content inside a plaintext's layer, and what its extension slot holds. */
export function openDmEventLayer(plaintext: Uint8Array): {
  content: Uint8Array;
  extensions: OpenedExtensions;
} {
  return openControlLayerWithExtensions(plaintext, profileOfContent);
}

/**
 * The plaintext a planner made (an empty extension slot), with the sender
 * certificate and `sealed_at` of THIS seal put in. A plaintext that already
 * carries extensions is refused: a certificate is minted for one recipient
 * device at one moment, and one bound to another is the bug this catches.
 */
export function withSenderExtensions(
  plaintext: Uint8Array,
  extensions: SealedExtensions,
  sessionSuite: number,
): Uint8Array {
  const { content, extensions: present } = openDmEventLayer(plaintext);
  if (present.senderCert !== undefined || present.sealedAtMs !== undefined) {
    throw new DmEventError(
      "DM_EVENT_MALFORMED",
      "the plaintext already carries a certificate; it is put in at the seal",
    );
  }
  const suited = withSuite(content, sessionSuite);
  return sealLayer(suited, profileOfContent(suited), extensions);
}

/**
 * The labelled content with its suite field (the second, after the label) naming
 * the session it is sealed in. Every labelled plaintext and the message body have
 * the field in that place, and no other field depends on it: the plan form and
 * the sealed form differ in that field alone.
 */
function withSuite(content: Uint8Array, sessionSuite: number): Uint8Array {
  const f = fields(content);
  if (f.length < 2) throw new DmEventError("DM_EVENT_MALFORMED", "no label and suite");
  f[1] = new TextEncoder().encode(String(sessionSuiteByte(sessionSuite)));
  return canonicalBytes(f);
}

// ── Content events ──

/** A message or an edit as the author's devices hand it over: a bound body with its position. */
export function encodeDmMessage(fields: BoundFields, body: MessageBody): Uint8Array {
  if (fields.purpose !== "message" && fields.purpose !== "edit") {
    throw new DmEventError("DM_EVENT_MALFORMED", `a DM message is not sealed as ${fields.purpose}`);
  }
  if (!isAuthorPosition(body.position)) {
    throw new DmEventError("DM_EVENT_MALFORMED", "a DM message carries its author position");
  }
  // A sender's card key rides GROUP messages only (`MessageBody.profileKey`): the two
  // sides of a DM hold each other's key through the grant the conversation causes.
  // MUTATION: sealed anyway — a DM hands its peer a key outside the grant's rules.
  if (body.profileKey !== undefined) {
    throw new DmEventError("DM_EVENT_MALFORMED", "a DM message carries no profile key");
  }
  // A DM body is a session's object; the plan form names `DM_EVENT_SUITE`.
  return encodeBoundBody(fields, body, requireSessionSuite);
}

// ── Control events of the content plane ──

export interface DmDeleted {
  eventId: string;
  conversationId: string;
  messageIds: string[];
  deletedAt: string;
  /** The delete's position on the author's clock: its version, which a stale copy loses to. */
  position: number;
}

export interface DmReactionSet {
  eventId: string;
  conversationId: string;
  messageId: string;
  /** null: the sender's reaction is removed. */
  emoji: string | null;
  /** The author's clock at the act: the last writer by it wins. */
  setAt: number;
}

export interface DmPinSet {
  eventId: string;
  conversationId: string;
  messageId: string;
  pinned: boolean;
  setAt: number;
}

export interface DmReceipt {
  eventId: string;
  conversationId: string;
  /** A position: every message of the other party at or below it is read. */
  readThrough: number;
}

/** The most message ids one delete names (the bulk delete's bound, as `message.delete-bulk`'s). */
export const DM_DELETE_MAX_IDS = 100;
/** An emoji is a short grapheme cluster; a long string is not a reaction. */
const EMOJI_MAX_CHARS = 32;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

export function encodeDmDeleted(e: DmDeleted): Uint8Array {
  if (e.messageIds.length < 1 || e.messageIds.length > DM_DELETE_MAX_IDS) {
    throw new DmEventError(
      "DM_EVENT_MALFORMED",
      `a delete names 1 to ${DM_DELETE_MAX_IDS} messages`,
    );
  }
  return control("message.deleted", {
    event_id: e.eventId,
    conversation_id: e.conversationId,
    message_ids: e.messageIds,
    deleted_at: e.deletedAt,
    position: e.position,
  });
}

export function encodeDmReactionSet(e: DmReactionSet): Uint8Array {
  return control("reaction.set", {
    event_id: e.eventId,
    conversation_id: e.conversationId,
    message_id: e.messageId,
    emoji: e.emoji,
    set_at: e.setAt,
  });
}

export function encodeDmPinSet(e: DmPinSet): Uint8Array {
  return control("pin.set", {
    event_id: e.eventId,
    conversation_id: e.conversationId,
    message_id: e.messageId,
    pinned: e.pinned,
    set_at: e.setAt,
  });
}

export function encodeDmReceipt(e: DmReceipt): Uint8Array {
  return control("receipt", {
    event_id: e.eventId,
    conversation_id: e.conversationId,
    read_through: e.readThrough,
  });
}

/**
 * A control event of another package framed under its label: the
 * JSON payload with its `event_id` and, where it has one, its
 * `conversation_id`. The fields are the owner's to define and to read.
 */
export function encodeDmControl(
  type: Exclude<DmEventType, DmContentEventType | "retry.resend">,
  payload: { event_id: string; conversation_id?: string } & Record<string, unknown>,
): Uint8Array {
  if (EXISTING_LABELS.has(dmControlLabel(type)) || BYTE_PAYLOAD_TYPES.has(type)) {
    throw new DmEventError(
      "DM_EVENT_MALFORMED",
      `${type} carries a format of its own; frame it with its encoder`,
    );
  }
  return control(type, payload);
}

/**
 * A control whose payload is a format of its own (`BYTE_PAYLOAD_TYPES`):
 * `[event_id, conversation_id or "", inner]` under its DM label.
 */
export function encodeDmControlBytes(
  type: DmEventType,
  e: { eventId: string; conversationId: string | null; inner: Uint8Array },
): Uint8Array {
  if (!BYTE_PAYLOAD_TYPES.has(type)) {
    throw new DmEventError("DM_EVENT_MALFORMED", `${type} is not a control framed as bytes`);
  }
  if (!EVENT_ID.test(e.eventId)) {
    throw new DmEventError("DM_EVENT_MALFORMED", `${type}: event_id is not 32 hex digits`);
  }
  const payload = canonicalBytes([e.eventId, e.conversationId ?? "", e.inner]);
  requireFitsSealable(type, payload.length);
  return sealLabelled(dmControlLabel(type), payload, DM_EVENT_SUITE);
}

/**
 * The most a control of `type` may carry when it is planned: the smallest control
 * capacity of the suites this build may seal its session under (`sealableControlCapacity`). A
 * control is planned under `DM_EVENT_SUITE` and sealed under its
 * session's suite; checked against that suite's own capacity alone, it could be too large
 * for the session it is sealed in. What a list-bearing writer cuts its list by.
 */
export function dmControlCapacity(type: DmEventType): number {
  return sealableControlCapacity(dmControlLabel(type));
}

/** Refuse, by name, a control larger than any session it may be sealed in can hold. */
function requireFitsSealable(type: DmEventType, payloadBytes: number): void {
  const label = dmControlLabel(type);
  // A content-sized label (a caps answer) is padded as content: no control capacity.
  if (isContentProfileLabel(label)) return;
  const capacity = sealableControlCapacity(label);
  // MUTATION: not checked — a control planned under suite 1's size is refused at the seal
  // of its suite-2 session, after its job was planned and its deposit scheduled.
  if (payloadBytes > capacity) {
    throw new ControlTooLargeError(
      `${type}: a payload of ${payloadBytes} bytes, the control holds ${capacity}`,
    );
  }
}

function control(type: DmEventType, payload: Record<string, unknown>): Uint8Array {
  if (typeof payload.event_id !== "string" || !EVENT_ID.test(payload.event_id)) {
    throw new DmEventError("DM_EVENT_MALFORMED", `${type}: event_id is not 32 hex digits`);
  }
  // Checked on the way out exactly as it is on the way in: a writer cannot make
  // what its own reader refuses.
  const json = JSON.stringify(payload);
  readControlPayload(type, json, DM_EVENT_SUITE);
  // The declared maximum of the label (`dmControlBounds.ts`), then the capacity: refused
  // by name at the plan, never padded past the control size at the seal.
  requireDmControlFieldBounds(type, payload);
  requireFitsSealable(type, new TextEncoder().encode(json).length);
  return sealLabelled(dmControlLabel(type), json, DM_EVENT_SUITE);
}

// ── Reading ──

/** A DM event read from the plaintext its ratchet opened, before any sender rule is judged. */
export type DmEventRead =
  | { type: "message.new" | "message.edited" | "retry.resend"; bound: BoundBody }
  | { type: "message.deleted"; event: DmDeleted }
  | { type: "reaction.set"; event: DmReactionSet }
  | { type: "pin.set"; event: DmPinSet }
  | { type: "receipt"; event: DmReceipt }
  | {
      /**
       * A control of another package, under a label of this catalogue — or a
       * pairwise GROUP control (`groupEvent.ts`): the same shape, the same
       * decode, owned by the package whose event it is.
       */
      type: Exclude<DmEventType, DmContentEventType | "retry.resend"> | GroupControlEventType;
      eventId: string | null;
      conversationId: string | null;
      /** The JSON payload of an `anchat-dm-*` label; null for one framed as bytes or a kept label. */
      fields: Record<string, unknown> | null;
      /** The payload of a control framed as bytes, for its owner's decoder; null otherwise. */
      inner: Uint8Array | null;
      /** The plaintext as it came, for an owner whose format kept its label. */
      plaintext: Uint8Array;
      /**
       * The suite the plaintext names — checked equal to the suite of the session
       * that opened it — for an owner that reads the plaintext again.
       */
      suite: number;
    };

/**
 * Read a DM event: its label names the type (the purpose does, for a message
 * body), and a content-plane body is read exactly. Throws `DmEventError`, the
 * body's own errors (`BoundPlaintextError`, `MessageBodyError`) or the suite's.
 */
export function readDmEvent(plaintext: Uint8Array, sessionSuite: number): DmEventRead {
  const { content } = openDmEventLayer(plaintext);
  const f = fields(content);
  if (f.length < 2) throw new DmEventError("DM_EVENT_MALFORMED", "no label and suite");
  const label = text(f[0], "label");
  // The suite the plaintext names against the session that opened it,
  // before anything else is read: ONE check for every label of the catalogue,
  // the pairwise group controls included.
  const named = requireSessionSuite(decimal(text(f[1], "suite"), "suite"), label);
  if (named !== sessionSuite) {
    // MUTATION: not compared — a suite-1 session carries an event naming suite 2.
    throw new DmEventError(
      "DM_EVENT_SUITE_MISMATCH",
      `${label} names suite ${named}, its session runs suite ${sessionSuite}`,
    );
  }
  if (label === LABEL_MESSAGE_BODY) {
    const bound = decodeBoundBody(plaintext, requireSessionSuite);
    const purpose = bound.fields.purpose;
    const type =
      purpose === "message"
        ? "message.new"
        : purpose === "edit"
          ? "message.edited"
          : "retry.resend";
    if (type !== "retry.resend" && !isAuthorPosition(bound.body.position)) {
      throw new DmEventError("DM_EVENT_MALFORMED", `${type} carries no author position`);
    }
    // REFUSED HERE, in the one reader of a DM body, and not in the shared decoder
    // (which a group body goes through too): a message, an edit and a resend alike.
    // Nothing on the DM path stores a key from a body, and a field this reader let
    // through would be one a later change could start trusting.
    // MUTATION: let through — a DM becomes a carrier of profile keys nobody judges.
    if (bound.body.profileKey !== undefined) {
      throw new DmEventError("DM_EVENT_MALFORMED", `${type} carries a profile key`);
    }
    return { type, bound };
  }
  const existing = EXISTING_LABELS.get(label);
  if (existing) {
    return {
      type: existing as Exclude<DmEventType, DmContentEventType | "retry.resend">,
      eventId: null,
      conversationId: null,
      fields: null,
      inner: null,
      plaintext,
      suite: named,
    };
  }
  const type = NEW_LABELS.get(label);
  if (!type) {
    let group;
    try {
      group = readGroupControl(label, f, plaintext, sessionSuite);
    } catch (err) {
      if (err instanceof GroupEventError) throw new DmEventError("DM_EVENT_MALFORMED", err.message);
      throw err;
    }
    if (group) return { ...group, suite: named };
    throw new DmEventError("DM_EVENT_UNKNOWN_LABEL", `label ${label}`);
  }
  if (f.length !== 3)
    throw new DmEventError("DM_EVENT_MALFORMED", `${type}: not a labelled plaintext`);
  if (BYTE_PAYLOAD_TYPES.has(type)) {
    const b = fields(f[2]);
    if (b.length !== 3)
      throw new DmEventError("DM_EVENT_MALFORMED", `${type}: not id, conversation and payload`);
    const eventId = text(b[0], "event_id");
    if (!EVENT_ID.test(eventId)) {
      throw new DmEventError("DM_EVENT_MALFORMED", `${type}: event_id is not 32 hex digits`);
    }
    const conversation = text(b[1], "conversation_id");
    return {
      type: type as Exclude<DmEventType, DmContentEventType | "retry.resend">,
      eventId,
      conversationId: conversation === "" ? null : conversation,
      fields: null,
      inner: b[2],
      plaintext,
      suite: named,
    };
  }
  return readControlPayload(type, text(f[2], "payload"), named, plaintext);
}

/**
 * THE one decode of a DM event (the pipeline's, once per deposit; its result
 * is what every applier is handed, `OpenedDmEvent.body`). Every malformed body
 * is refused by name, `DmEventError` with its code (`DM_EVENT_MALFORMED`,
 * `DM_EVENT_UNKNOWN_LABEL`): the body's own errors (a bound body, a message
 * body, the layer's framing) are folded into `DM_EVENT_MALFORMED`. The one
 * refusal kept as itself is "this build cannot read it" (an unknown suite or
 * sealed extension, `isUnreadableByThisBuild`): intact, and readable by a
 * newer build — the pipeline keeps it as `update-required`.
 */
export function decodeDmEvent(plaintext: Uint8Array, sessionSuite: number): DmEventRead {
  try {
    return readDmEvent(plaintext, sessionSuite);
  } catch (err) {
    if (err instanceof DmEventError || isUnreadableByThisBuild(err)) throw err;
    throw new DmEventError(
      "DM_EVENT_MALFORMED",
      err instanceof Error ? `${err.name}: ${err.message}` : String(err),
    );
  }
}

function readControlPayload(
  type: DmEventType,
  json: string,
  suite: number,
  plaintext?: Uint8Array,
): DmEventRead {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new DmEventError("DM_EVENT_MALFORMED", `${type}: payload is not JSON`);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new DmEventError("DM_EVENT_MALFORMED", `${type}: payload is not an object`);
  }
  const p = raw as Record<string, unknown>;
  const eventId = p.event_id;
  if (typeof eventId !== "string" || !EVENT_ID.test(eventId)) {
    throw new DmEventError("DM_EVENT_MALFORMED", `${type}: event_id is not 32 hex digits`);
  }
  switch (type) {
    case "message.deleted": {
      exactKeys(type, p, ["event_id", "conversation_id", "message_ids", "deleted_at", "position"]);
      const ids = p.message_ids;
      if (
        !Array.isArray(ids) ||
        ids.length < 1 ||
        ids.length > DM_DELETE_MAX_IDS ||
        !ids.every(id => typeof id === "string" && id !== "") ||
        new Set(ids).size !== ids.length
      ) {
        throw new DmEventError("DM_EVENT_MALFORMED", `${type}: message_ids`);
      }
      return {
        type,
        event: {
          eventId,
          conversationId: id(type, p.conversation_id, "conversation_id"),
          messageIds: ids as string[],
          deletedAt: instant(type, p.deleted_at, "deleted_at"),
          position: position(type, p.position, "position"),
        },
      };
    }
    case "reaction.set": {
      exactKeys(type, p, ["event_id", "conversation_id", "message_id", "emoji", "set_at"]);
      if (
        p.emoji !== null &&
        (typeof p.emoji !== "string" || p.emoji === "" || p.emoji.length > EMOJI_MAX_CHARS)
      ) {
        throw new DmEventError("DM_EVENT_MALFORMED", `${type}: emoji`);
      }
      return {
        type,
        event: {
          eventId,
          conversationId: id(type, p.conversation_id, "conversation_id"),
          messageId: id(type, p.message_id, "message_id"),
          emoji: p.emoji as string | null,
          setAt: position(type, p.set_at, "set_at"),
        },
      };
    }
    case "pin.set": {
      exactKeys(type, p, ["event_id", "conversation_id", "message_id", "pinned", "set_at"]);
      if (typeof p.pinned !== "boolean") {
        throw new DmEventError("DM_EVENT_MALFORMED", `${type}: pinned`);
      }
      return {
        type,
        event: {
          eventId,
          conversationId: id(type, p.conversation_id, "conversation_id"),
          messageId: id(type, p.message_id, "message_id"),
          pinned: p.pinned,
          setAt: position(type, p.set_at, "set_at"),
        },
      };
    }
    case "receipt": {
      exactKeys(type, p, ["event_id", "conversation_id", "read_through"]);
      return {
        type,
        event: {
          eventId,
          conversationId: id(type, p.conversation_id, "conversation_id"),
          readThrough: position(type, p.read_through, "read_through"),
        },
      };
    }
    default: {
      if (p.conversation_id !== undefined) id(type, p.conversation_id, "conversation_id");
      return {
        type: type as Exclude<DmEventType, DmContentEventType | "retry.resend">,
        eventId,
        conversationId: (p.conversation_id as string | undefined) ?? null,
        fields: p,
        inner: null,
        plaintext: plaintext ?? new Uint8Array(0),
        suite,
      };
    }
  }
}

// ── Who may send it ──

/** What the receiving device knows about the sender when it judges an event. */
export interface DmSenderContext {
  /** The proved sender (the certificate's), never the hint. */
  senderUserId: string;
  /** This account. */
  selfUserId: string;
  /** The conversation's other party, or null when the event names no conversation held here. */
  peerUserId: string | null;
  /** The sender is an account this device holds as a contact. */
  senderIsContact: boolean;
  /** This device's request to the sender is out (for `dm.accept`). */
  requestOutToSender: boolean;
  /** The author of each message the event is about (for `author` and `message-party`). */
  authors: readonly string[];
}

/**
 * Whether the sender may send this event; false is `DM_EVENT_NOT_PERMITTED`,
 * dropped and logged by the caller. `session-peer` is judged by the pipeline
 * (the confirm opened under that session, kind 0x03) and is true here.
 */
export function isDmEventPermitted(type: DmEventType, ctx: DmSenderContext): boolean {
  const self = ctx.senderUserId === ctx.selfUserId;
  const party = self || (ctx.peerUserId !== null && ctx.senderUserId === ctx.peerUserId);
  switch (DM_EVENT_SENDERS[type]) {
    case "either-party":
      return party;
    case "author":
      return party && ctx.authors.length > 0 && ctx.authors.every(a => a === ctx.senderUserId);
    case "own-devices":
      return self;
    case "contact":
      return !self && ctx.senderIsContact;
    case "requested-party":
      return !self && ctx.requestOutToSender;
    case "anyone":
      return true;
    case "session-peer":
      return true;
    case "message-party":
      return party;
    case "contact-or-own":
      return self || ctx.senderIsContact;
  }
}

// ── Small readers ──

function fields(bytes: Uint8Array): Uint8Array[] {
  try {
    return parseCanonical(bytes);
  } catch (err) {
    throw new DmEventError("DM_EVENT_MALFORMED", err instanceof Error ? err.message : String(err));
  }
}

function text(bytes: Uint8Array, what: string): string {
  try {
    return dec.decode(bytes);
  } catch {
    throw new DmEventError("DM_EVENT_MALFORMED", `${what} is not UTF-8`);
  }
}

function decimal(value: string, what: string): number {
  if (!/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new DmEventError("DM_EVENT_MALFORMED", `${what} is not an integer`);
  }
  return Number(value);
}

function exactKeys(type: DmEventType, p: Record<string, unknown>, keys: readonly string[]): void {
  const want = new Set(keys);
  for (const k of Object.keys(p)) {
    if (!want.has(k)) throw new DmEventError("DM_EVENT_MALFORMED", `${type}: unknown field ${k}`);
  }
  for (const k of keys) {
    if (!(k in p)) throw new DmEventError("DM_EVENT_MALFORMED", `${type}: no ${k}`);
  }
}

function id(type: DmEventType, v: unknown, what: string): string {
  if (typeof v !== "string" || v === "" || v.length > 64) {
    throw new DmEventError("DM_EVENT_MALFORMED", `${type}: ${what}`);
  }
  return v;
}

function instant(type: DmEventType, v: unknown, what: string): string {
  if (typeof v !== "string" || !ISO_INSTANT.test(v) || Number.isNaN(Date.parse(v))) {
    throw new DmEventError("DM_EVENT_MALFORMED", `${type}: ${what} is not an instant`);
  }
  return v;
}

function position(type: DmEventType, v: unknown, what: string): number {
  if (!isAuthorPosition(v)) {
    throw new DmEventError("DM_EVENT_MALFORMED", `${type}: ${what} is not an author position`);
  }
  return v;
}

/**
 * The suite a planner's PLAN FORM names (see the file header): the seal replaces
 * it with the suite of the session the event is sealed in (`withSenderExtensions`).
 */
export const DM_EVENT_SUITE = CURRENT_SUITE.id;
