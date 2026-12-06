/**
 * The group event catalogue: what a deposit between the
 * members of a private group says.
 *
 * TWO CARRIERS, ONE LABEL RULE (as `dmEvent.ts`: the label is the meaning)
 *
 *  - CONTENT events ride kind 0x20: the plaintext below is sealed ONCE under
 *    the author's sender chain (one chain step per act) and that ciphertext
 *    is what every member's deposit carries. A message or an edit is the bound
 *    body (`boundPlaintext.ts`) read as `group.message.new` / `.edited`; every
 *    other content event is a labelled JSON control under
 *    `anchat-<type>-v1`. The plaintext has an EMPTY extension slot: the sender
 *    certificate binds one recipient device, so it cannot live inside a
 *    ciphertext every member shares; it rides the deposit body instead.
 *  - CONTROL events (sender key, introduction, state link, invitation, ...) are
 *    pairwise: labelled JSON controls in a DM-class deposit (kind 0x02..0x04),
 *    decoded by the DM path (`readDmEvent` hands them to `readGroupControl`).
 *
 * This module imports nothing of the transport: the catalogue is data.
 */

import { canonicalBytes, parseCanonical } from "./canonical";
import { toHex } from "../utils/encoding";
import { randomBytes } from "@/data/crypto/core";
import {
  requireKnownSuite,
  requireSameSuite,
  requireSessionSuite,
  type SuiteReader,
} from "./cipherSuite";
import {
  isContentProfileLabel,
  decodeBoundBody,
  encodeBoundBody,
  LABEL_MESSAGE_BODY,
  sealableControlCapacity,
  sealLabelled,
  type BoundBody,
  type BoundFields,
} from "./boundPlaintext";
import { isAuthorPosition, type MessageBody } from "./messageBody";
import { ControlTooLargeError, controlProfile } from "./padding";
import { openControlLayerWithExtensions } from "./sealedLayer";
import { CURRENT_SUITE, suiteSpec, UnsupportedSuiteError } from "./cipherSuite";

/** Content events: sealed under the sender chain, carried as kind 0x20. */
export const GROUP_CONTENT_EVENT_TYPES = [
  "group.message.new",
  "group.message.edited",
  "group.message.deleted",
  "group.reaction.set",
  "group.pin.set",
  "group.receipt",
] as const;
export type GroupContentEventType = (typeof GROUP_CONTENT_EVENT_TYPES)[number];

/** Control events: pairwise, a DM-class deposit. Their fields are their owners'. */
export const GROUP_CONTROL_EVENT_TYPES = [
  "group.sender-key",
  // A member's device asks a sender device for the key of its CURRENT epoch, which it does
  // not hold (`groupKeyWant.ts`). Sent by any ACCEPTED member
  // (the role `member`, judged by the applier against the sender's verified chain and the
  // asking account's verified roster), to ONE device (`toDevice`): the sender device named.
  // Fields: `conversation_id`, `sender_device_id`, `epoch`, `min_message_number`, `numbers`.
  "group.key-want",
  // The author's answer to a key want: the keys of the message numbers the want
  // named, each at or after the asker's entitlement, to the ONE asking device.
  // Fields: `conversation_id`, `sender_device_id`, `epoch`, `signing_public` (null only with no
  // key), `keys: [{message_number, message_key}]`, `numbers` (the want's, copied: what it answers).
  "group.message-keys",
  "group.exempt",
  // The group log's
  // pairwise controls. Fields are read by `grouplog/control.ts`, strictly. A private group's
  // membership travels in its log; the old chain's links, invitations, accepts, catch-up
  // and introductions are gone with the chain, and so is the admins' ban-list control
  // (the bans are in the log's admin layer).
  "glog.invite",
  "glog.notice",
  "glog.slot",
  "group.secret",
  "group.secret-want",
  "group.rejoin-request",
  "group.rejoin-ask",
  "group.leave-request",
] as const;
export type GroupControlEventType = (typeof GROUP_CONTROL_EVENT_TYPES)[number];

export type GroupEventType = GroupContentEventType | GroupControlEventType;

const CONTENT_SET: ReadonlySet<string> = new Set(GROUP_CONTENT_EVENT_TYPES);
const CONTROL_SET: ReadonlySet<string> = new Set(GROUP_CONTROL_EVENT_TYPES);

export const isGroupContentEventType = (t: string): t is GroupContentEventType =>
  CONTENT_SET.has(t);
export const isGroupEventType = (t: string): t is GroupEventType =>
  CONTENT_SET.has(t) || CONTROL_SET.has(t);
export const isGroupControlEventType = (t: string): t is GroupControlEventType =>
  CONTROL_SET.has(t);

export type GroupEventRefusal =
  | "GROUP_EVENT_MALFORMED"
  | "GROUP_EVENT_UNKNOWN_LABEL"
  | "GROUP_EVENT_NOT_PERMITTED";

/** A group event refused, by name. Every refusal drops the event and is logged. */
export class GroupEventError extends Error {
  readonly code: GroupEventRefusal;
  constructor(code: GroupEventRefusal, message: string) {
    super(`group event: ${message} [${code}]`);
    this.name = "GroupEventError";
    this.code = code;
  }
}

/** `anchat-<type>-v1`: one label per type, derived, so a type cannot lack one. */
export function groupEventLabel(type: GroupEventType): string {
  return `anchat-${type}-v1`;
}

const LABELS: ReadonlyMap<string, GroupEventType> = new Map(
  [...GROUP_CONTENT_EVENT_TYPES, ...GROUP_CONTROL_EVENT_TYPES]
    .filter(t => t !== "group.message.new" && t !== "group.message.edited")
    .map(t => [groupEventLabel(t), t] as const),
);

/** Whether a label names a group event (the DM reader hands these over). */
export function isGroupEventLabel(label: string): boolean {
  return LABELS.has(label);
}

const dec = new TextDecoder("utf-8", { fatal: true });
const EVENT_ID = /^[0-9a-f]{32}$/;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const EMOJI_MAX_CHARS = 32;
/** The most message ids one delete names (the DM bound). */
export const GROUP_DELETE_MAX_IDS = 100;

export function mintGroupEventId(): string {
  // Not a clock, not a counter: 128 random bits from the OS CSPRNG.
  return toHex(randomBytes(16));
}

// ── Content events ──

export interface GroupDeleted {
  eventId: string;
  conversationId: string;
  messageIds: string[];
  deletedAt: string;
  position: number;
}
export interface GroupReactionSet {
  eventId: string;
  conversationId: string;
  messageId: string;
  emoji: string | null;
  setAt: number;
}
export interface GroupPinSet {
  eventId: string;
  conversationId: string;
  messageId: string;
  pinned: boolean;
  setAt: number;
}
export interface GroupReceipt {
  eventId: string;
  conversationId: string;
  /** A position: every message of the receiving AUTHOR at or below it is read. */
  readThrough: number;
}

/** A message or an edit of a group, as its author seals it once: the bound body with its position. */
export function encodeGroupMessage(fields: BoundFields, body: MessageBody): Uint8Array {
  if (fields.purpose !== "message" && fields.purpose !== "edit") {
    throw new GroupEventError(
      "GROUP_EVENT_MALFORMED",
      `a group message is not sealed as ${fields.purpose}`,
    );
  }
  if (!isAuthorPosition(body.position)) {
    throw new GroupEventError(
      "GROUP_EVENT_MALFORMED",
      "a group message carries its author position",
    );
  }
  // Sealed under a sender chain, never a session's envelope: suite 1.
  return encodeBoundBody(fields, body, requireKnownSuite);
}

export function encodeGroupDeleted(e: GroupDeleted): Uint8Array {
  if (e.messageIds.length < 1 || e.messageIds.length > GROUP_DELETE_MAX_IDS) {
    throw new GroupEventError(
      "GROUP_EVENT_MALFORMED",
      `a delete names 1 to ${GROUP_DELETE_MAX_IDS} messages`,
    );
  }
  return control("group.message.deleted", {
    event_id: e.eventId,
    conversation_id: e.conversationId,
    message_ids: e.messageIds,
    deleted_at: e.deletedAt,
    position: e.position,
  });
}

export function encodeGroupReactionSet(e: GroupReactionSet): Uint8Array {
  return control("group.reaction.set", {
    event_id: e.eventId,
    conversation_id: e.conversationId,
    message_id: e.messageId,
    emoji: e.emoji,
    set_at: e.setAt,
  });
}

export function encodeGroupPinSet(e: GroupPinSet): Uint8Array {
  return control("group.pin.set", {
    event_id: e.eventId,
    conversation_id: e.conversationId,
    message_id: e.messageId,
    pinned: e.pinned,
    set_at: e.setAt,
  });
}

export function encodeGroupReceipt(e: GroupReceipt): Uint8Array {
  return control("group.receipt", {
    event_id: e.eventId,
    conversation_id: e.conversationId,
    read_through: e.readThrough,
  });
}

/** A pairwise group control framed under its label: the JSON payload with its `event_id`. */
export function encodeGroupControl(
  type: GroupControlEventType,
  payload: { event_id: string; conversation_id?: string } & Record<string, unknown>,
): Uint8Array {
  if (type === GROUP_SENDER_KEY_EVENT) {
    // Its payload is bytes, framed by `encodeGroupSenderKey`: written as JSON it is
    // a shape no reader takes.
    throw new GroupEventError(
      "GROUP_EVENT_MALFORMED",
      "group.sender-key is framed as bytes: encodeGroupSenderKey",
    );
  }
  return control(type, payload);
}

function control(type: GroupEventType, payload: Record<string, unknown>): Uint8Array {
  if (typeof payload.event_id !== "string" || !EVENT_ID.test(payload.event_id)) {
    throw new GroupEventError("GROUP_EVENT_MALFORMED", `${type}: event_id is not 32 hex digits`);
  }
  const json = JSON.stringify(payload);
  // Written only as it is read: a writer cannot make what its own reader refuses.
  readGroupPayload(type, json, new Uint8Array(0));
  // A PAIRWISE control is sealed in its session's suite: planned under suite 1's form, it is
  // held to the smallest control capacity a build may seal under, as a DM
  // control is, never padded past the control size at its seal.
  // MUTATION: not checked — a group control planned under 2048 is refused at its suite-2 seal.
  const label = groupEventLabel(type);
  if (CONTROL_SET.has(type) && !isContentProfileLabel(label)) {
    const capacity = sealableControlCapacity(label);
    const bytes = new TextEncoder().encode(json).length;
    if (bytes > capacity) {
      throw new ControlTooLargeError(
        `${type}: a payload of ${bytes} bytes, the control holds ${capacity}`,
      );
    }
  }
  // Group content keeps suite 1 (a sender chain's); a pairwise control's plan form
  // names it too, and its seal names its session's (`withSenderExtensions`).
  return sealLabelled(label, json, GROUP_EVENT_SUITE);
}

// ── Reading ──

export type GroupContentRead =
  | { type: "group.message.new" | "group.message.edited"; bound: BoundBody }
  | { type: "group.message.deleted"; event: GroupDeleted }
  | { type: "group.reaction.set"; event: GroupReactionSet }
  | { type: "group.pin.set"; event: GroupPinSet }
  | { type: "group.receipt"; event: GroupReceipt };

/** A pairwise group control as the owners' appliers read it. */
export interface GroupControlRead {
  type: GroupControlEventType;
  eventId: string;
  conversationId: string | null;
  fields: Record<string, unknown>;
  /** The bytes a byte-framed control carries (`group.sender-key`'s distribution); null otherwise. */
  inner: Uint8Array | null;
  plaintext: Uint8Array;
}

/**
 * The one group control whose payload is a format of its own: a sender key's
 * distribution, itself a labelled plaintext (`LABEL_SENDER_KEY_DISTRIBUTION`), framed
 * `[event_id, conversation_id, distribution]` under the control's label and read back
 * with the same framing (`readGroupControl`). It had no writer and no reader of that
 * shape: the carrier asked the DM codec, which refused it, and the reader parsed it as
 * JSON — no sender key ever reached a member.
 */
export const GROUP_SENDER_KEY_EVENT = "group.sender-key" as const;

export function encodeGroupSenderKey(e: {
  eventId: string;
  conversationId: string;
  inner: Uint8Array;
}): Uint8Array {
  if (!EVENT_ID.test(e.eventId)) {
    throw new GroupEventError(
      "GROUP_EVENT_MALFORMED",
      "group.sender-key: event_id is not 32 hex digits",
    );
  }
  if (e.conversationId === "" || e.inner.length === 0) {
    throw new GroupEventError(
      "GROUP_EVENT_MALFORMED",
      "group.sender-key: no conversation or no key",
    );
  }
  return sealLabelled(
    groupEventLabel(GROUP_SENDER_KEY_EVENT),
    canonicalBytes([e.eventId, e.conversationId, e.inner]),
    // The plan form: the carrier's seal names its session's suite.
    GROUP_EVENT_SUITE,
  );
}

function readGroupSenderKey(
  f: Uint8Array[],
  label: string,
  plaintext: Uint8Array,
  sessionSuite: number,
): GroupControlRead {
  if (f.length !== 3) {
    throw new GroupEventError("GROUP_EVENT_MALFORMED", `${label}: not a labelled plaintext`);
  }
  // A pairwise control, sealed in a session's envelope.
  sessionsOwn(sessionSuite)(decimal(text(f[1], "suite")), label);
  const b = fields(f[2]);
  if (b.length !== 3) {
    throw new GroupEventError(
      "GROUP_EVENT_MALFORMED",
      "group.sender-key: not id, conversation and distribution",
    );
  }
  const eventId = text(b[0], "event_id");
  if (!EVENT_ID.test(eventId)) {
    throw new GroupEventError(
      "GROUP_EVENT_MALFORMED",
      "group.sender-key: event_id is not 32 hex digits",
    );
  }
  const conversationId = text(b[1], "conversation_id");
  if (conversationId === "" || b[2].length === 0) {
    throw new GroupEventError(
      "GROUP_EVENT_MALFORMED",
      "group.sender-key: no conversation or no key",
    );
  }
  return {
    type: GROUP_SENDER_KEY_EVENT,
    eventId,
    conversationId,
    fields: {},
    inner: b[2],
    plaintext,
  };
}

function padProfile(content: Uint8Array) {
  const f = fields(content);
  if (f.length < 2) throw new GroupEventError("GROUP_EVENT_MALFORMED", "no label and suite");
  const label = text(f[0], "label");
  // The one rule (`isContentProfileLabel`): a content-sized group control (an
  // invitation, a link) read here must be opened at its own size to be refused by
  // its label, not by its padding.
  if (isContentProfileLabel(label)) return "content" as const;
  const suite = requireKnownSuite(decimal(text(f[1], "suite")), label);
  const spec = suiteSpec(suite);
  if (!spec) throw new UnsupportedSuiteError(suite, label);
  return controlProfile(spec.controlBytes);
}

/**
 * Read a CONTENT plaintext (what a sender chain opened): its label names the
 * type, the purpose of a bound body names message or edit. Anything else —
 * including a DM label — is refused: a 0x20 deposit carries group content only.
 */
export function readGroupContent(plaintext: Uint8Array): GroupContentRead {
  const { content } = openControlLayerWithExtensions(plaintext, padProfile);
  const f = fields(content);
  const label = text(f[0], "label");
  if (label === LABEL_MESSAGE_BODY) {
    // Sealed under a sender chain, never a session's envelope: suite 2 is the scope.
    const bound = decodeBoundBody(plaintext, requireKnownSuite);
    const purpose = bound.fields.purpose;
    if (purpose !== "message" && purpose !== "edit") {
      throw new GroupEventError("GROUP_EVENT_MALFORMED", `a group message sealed as ${purpose}`);
    }
    if (!isAuthorPosition(bound.body.position)) {
      throw new GroupEventError(
        "GROUP_EVENT_MALFORMED",
        "a group message carries no author position",
      );
    }
    return { type: purpose === "message" ? "group.message.new" : "group.message.edited", bound };
  }
  const type = LABELS.get(label);
  if (!type) throw new GroupEventError("GROUP_EVENT_UNKNOWN_LABEL", `label ${label}`);
  if (!isGroupContentEventType(type)) {
    throw new GroupEventError("GROUP_EVENT_NOT_PERMITTED", `${type} is not group content`);
  }
  const read = readGroupPayload(type, labelledJson(f, label, requireKnownSuite), plaintext);
  return read as GroupContentRead;
}

/**
 * Read a pairwise group CONTROL (the DM path's decode hands labels it does not
 * own here). Null when `label` is not a group control's. `sessionSuite` is the
 * suite of the session that opened it: a control naming another is refused, as every object of a session is.
 */
export function readGroupControl(
  label: string,
  f: Uint8Array[],
  plaintext: Uint8Array,
  sessionSuite: number,
): GroupControlRead | null {
  const type = LABELS.get(label);
  if (!type || !isGroupControlEventType(type)) return null;
  if (type === GROUP_SENDER_KEY_EVENT) {
    return readGroupSenderKey(f, label, plaintext, sessionSuite);
  }
  // A pairwise control, sealed in a session's envelope.
  return readGroupPayload(
    type,
    labelledJson(f, label, sessionsOwn(sessionSuite)),
    plaintext,
  ) as GroupControlRead;
}

/**
 * The reader of a session object's suite: any session suite this build reads,
 * and only the one of the session that opened it (`SuiteMismatchError` otherwise).
 */
function sessionsOwn(sessionSuite: number): SuiteReader {
  return (value, what) => {
    const suite = requireSessionSuite(value, what);
    // MUTATION: not compared — a control naming suite 2 read off a suite-1 session.
    requireSameSuite(what, sessionSuite, suite);
    return suite;
  };
}

/** A labelled JSON payload, its suite read by the caller's reader: group content
 * (a sender chain's) by `requireKnownSuite`, a pairwise control (a session's) by
 * its session's own (`sessionsOwn`). */
function labelledJson(f: Uint8Array[], label: string, readSuite: SuiteReader): string {
  if (f.length !== 3) {
    throw new GroupEventError("GROUP_EVENT_MALFORMED", `${label}: not a labelled plaintext`);
  }
  readSuite(decimal(text(f[1], "suite")), label);
  return text(f[2], "payload");
}

function readGroupPayload(
  type: GroupEventType,
  json: string,
  plaintext: Uint8Array,
): GroupContentRead | GroupControlRead {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new GroupEventError("GROUP_EVENT_MALFORMED", `${type}: payload is not JSON`);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new GroupEventError("GROUP_EVENT_MALFORMED", `${type}: payload is not an object`);
  }
  const p = raw as Record<string, unknown>;
  const eventId = p.event_id;
  if (typeof eventId !== "string" || !EVENT_ID.test(eventId)) {
    throw new GroupEventError("GROUP_EVENT_MALFORMED", `${type}: event_id is not 32 hex digits`);
  }
  switch (type) {
    case "group.message.deleted": {
      exactKeys(type, p, ["event_id", "conversation_id", "message_ids", "deleted_at", "position"]);
      const ids = p.message_ids;
      if (
        !Array.isArray(ids) ||
        ids.length < 1 ||
        ids.length > GROUP_DELETE_MAX_IDS ||
        !ids.every(i => typeof i === "string" && i !== "") ||
        new Set(ids).size !== ids.length
      ) {
        throw new GroupEventError("GROUP_EVENT_MALFORMED", `${type}: message_ids`);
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
    case "group.reaction.set": {
      exactKeys(type, p, ["event_id", "conversation_id", "message_id", "emoji", "set_at"]);
      if (
        p.emoji !== null &&
        (typeof p.emoji !== "string" || p.emoji === "" || p.emoji.length > EMOJI_MAX_CHARS)
      ) {
        throw new GroupEventError("GROUP_EVENT_MALFORMED", `${type}: emoji`);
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
    case "group.pin.set": {
      exactKeys(type, p, ["event_id", "conversation_id", "message_id", "pinned", "set_at"]);
      if (typeof p.pinned !== "boolean") {
        throw new GroupEventError("GROUP_EVENT_MALFORMED", `${type}: pinned`);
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
    case "group.receipt": {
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
    case "group.message.new":
    case "group.message.edited":
      throw new GroupEventError("GROUP_EVENT_MALFORMED", `${type} is a message body`);
    default: {
      if (p.conversation_id !== undefined) id(type, p.conversation_id, "conversation_id");
      return {
        type: type as GroupControlEventType,
        eventId,
        conversationId: (p.conversation_id as string | undefined) ?? null,
        fields: p,
        inner: null,
        plaintext,
      };
    }
  }
}

/** The key a content event is replay-checked by: a message is its version, the rest their own id. */
export function groupEventIdOf(read: GroupContentRead): string {
  return "bound" in read
    ? `${read.bound.fields.messageId}:${read.bound.fields.versionId}`
    : read.event.eventId;
}

export function groupConversationOf(read: GroupContentRead): string {
  return "bound" in read ? read.bound.fields.conversationId : read.event.conversationId;
}

/** The position a content event carries, for the clock and the transport's bound. */
export function groupPositionOf(read: GroupContentRead): number {
  switch (read.type) {
    case "group.message.new":
    case "group.message.edited":
      return read.bound.body.position as number;
    case "group.message.deleted":
      return read.event.position;
    case "group.reaction.set":
    case "group.pin.set":
      return read.event.setAt;
    case "group.receipt":
      return read.event.readThrough;
  }
}

// ── Who may send it (judged against the head by the applier; the rule named here) ──

/**
 * `author`: whoever wrote the message the event is about; `admin-or-author`:
 * the author, or an OWNER/ADMIN of the HEAD (a delete of another's message,
 * `message-delete`'s rule moved); `member`: any ACCEPTED member.
 */
export type GroupSenderRule = "member" | "author" | "admin-or-author" | "admin";

export const GROUP_CONTENT_SENDERS: Readonly<Record<GroupContentEventType, GroupSenderRule>> = {
  "group.message.new": "member",
  "group.message.edited": "author",
  "group.message.deleted": "admin-or-author",
  "group.reaction.set": "member",
  "group.pin.set": "admin",
  "group.receipt": "member",
};

/**
 * Who may send a pairwise group control that is judged by its sender's standing in the group
 * (the rest are judged by their owners: the log's controls by the log, a key by its chain).
 */
export const GROUP_CONTROL_SENDERS: Readonly<
  Partial<Record<GroupControlEventType, GroupSenderRule>>
> = {
  "group.key-want": "member",
};

// ── Small readers ──

function fields(bytes: Uint8Array): Uint8Array[] {
  try {
    return parseCanonical(bytes);
  } catch (err) {
    throw new GroupEventError(
      "GROUP_EVENT_MALFORMED",
      err instanceof Error ? err.message : String(err),
    );
  }
}

function text(bytes: Uint8Array, what: string): string {
  try {
    return dec.decode(bytes);
  } catch {
    throw new GroupEventError("GROUP_EVENT_MALFORMED", `${what} is not UTF-8`);
  }
}

function decimal(value: string): number {
  if (!/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new GroupEventError("GROUP_EVENT_MALFORMED", "suite is not an integer");
  }
  return Number(value);
}

function exactKeys(type: string, p: Record<string, unknown>, keys: readonly string[]): void {
  const want = new Set(keys);
  for (const k of Object.keys(p)) {
    if (!want.has(k))
      throw new GroupEventError("GROUP_EVENT_MALFORMED", `${type}: unknown field ${k}`);
  }
  for (const k of keys) {
    if (!(k in p)) throw new GroupEventError("GROUP_EVENT_MALFORMED", `${type}: no ${k}`);
  }
}

function id(type: string, v: unknown, what: string): string {
  if (typeof v !== "string" || v === "" || v.length > 64) {
    throw new GroupEventError("GROUP_EVENT_MALFORMED", `${type}: ${what}`);
  }
  return v;
}

function instant(type: string, v: unknown, what: string): string {
  if (typeof v !== "string" || !ISO_INSTANT.test(v) || Number.isNaN(Date.parse(v))) {
    throw new GroupEventError("GROUP_EVENT_MALFORMED", `${type}: ${what} is not an instant`);
  }
  return v;
}

function position(type: string, v: unknown, what: string): number {
  if (!isAuthorPosition(v)) {
    throw new GroupEventError(
      "GROUP_EVENT_MALFORMED",
      `${type}: ${what} is not an author position`,
    );
  }
  return v;
}

/**
 * The suite group content is written under (a sender chain's), and the plan
 * form of a pairwise control, whose seal names its session's instead.
 */
export const GROUP_EVENT_SUITE = CURRENT_SUITE.id;
