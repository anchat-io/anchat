/**
 * What a v2 direct message actually encrypts.
 *
 * ONE CIPHERTEXT PER MESSAGE, NOT TWO
 *
 * v1 encrypted the text and, separately, the link preview — then put the
 * second ciphertext in the plaintext `metadata` column. That worked
 * because both used the same conversation key, so a second ciphertext cost
 * nothing to produce and nothing to address.
 *
 * Under v2 it costs a whole second fan-out: N more envelopes, N more ratchet
 * steps, for a subtitle under a link. Worse, it would leave a ciphertext in a
 * column the server reads, addressed to nobody in particular, at a moment when
 * the entire point of the change is that the server holds nothing readable.
 *
 * So everything that belongs to the message travels INSIDE the one encrypted
 * body. `metadata` keeps only what the client needs before decrypting — reply
 * ids, mentions, attachment descriptors — and never a second ciphertext.
 *
 * WHY JSON RATHER THAN A BYTE LAYOUT
 *
 * The body is already inside two authenticated layers by the time anyone reads
 * it, so framing buys no security here; what it would buy is a migration every
 * time a message grows a field. A message is the one structure in this protocol
 * that will keep growing.
 */

import {
  WIRE_LINK_PREVIEW_MAX_BYTES,
  WIRE_MESSAGE_MAX_ATTACHMENTS,
  WIRE_MESSAGE_MAX_CHARS,
} from "./wireSizes.gen";
import { fromBase64, toBase64 } from "../utils/encoding";
import { PROFILE_KEY_BYTES, assertEpoch } from "./profileKeys";
import {
  FETCH_CAPS_PER_FILE,
  FETCH_CAPS_PER_THUMBNAIL,
  CONTENT_ID_CAPS_FIELD,
  readWireCaps,
  requireSealableCaps,
  type FetchCaps,
} from "./fetchCaps";

/**
 * One attachment's entry in the body: its file key, its thumbnail's, its name,
 * and the fetch caps that let a recipient download it with no credential
 * (`fetchCaps.ts`), for as long as the file is kept — `caps` and `thumbCaps` (a
 * thumbnail's, when it has one), or none. Caps are written into the body once
 * the upload has stored the file (`runQueuedUpload`), so a body sealed before
 * that carries none.
 */
export type AttachmentKeyEntry = {
  key: string;
  thumbnailKey?: string;
  name?: string;
} & Partial<FetchCaps>;

export interface MessageBody {
  text: string;
  /** The link's Open Graph preview, when the sender found one. */
  linkPreview?: Record<string, unknown>;
  /**
   * The per-file keys of this message's attachments, raw, by attachment id.
   *
   * v1 wrapped each file key with the CONVERSATION key and shipped the result
   * in the plaintext metadata column. For a DM under v2 there is no
   * conversation key worth having: the ratchet is the conversation, and a
   * parallel long-lived symmetric key beside it would be a second, weaker way
   * to read the same chat — no forward secrecy, no post-compromise recovery,
   * and a single compromise recovering every file ever sent.
   *
   * So the key rides HERE, inside the one per-device ciphertext, and the
   * metadata column carries only what is not secret: the CID, the size, the
   * mime type, the dimensions. Someone who takes the server gets an encrypted
   * blob and no key, which is the guarantee the text already had.
   *
   * And the file's NAME (`name`): what the person called the
   * file ("passport_scan.pdf") is the message's content, not its metadata. It
   * used to travel in the plaintext descriptor and in `attachment.upload-meta`,
   * where the server stored and announced it.
   */
  attachmentKeys?: Record<string, AttachmentKeyEntry>;
  /**
   * Where the author placed this version, for a conversation whose order is the
   * author's (`seq_domain = 'author'`): a DM has no server topic,
   * so its order and its versions come from the author's hybrid clock
   * (`dmClock.ts`), and the position travels INSIDE the seal, where nobody but
   * the parties can move it. The message's position for a `message.new`, the
   * edit's for a `message.edited`. Absent for a group, whose order is the
   * server's.
   */
  position?: number;
  /**
   * A PRIVATE group message's place in the group's log: the head it was sealed
   * at, `(rev, entry_hash)` (hex). A member's join floor is the rev of the entry that invited
   * it, so a message sealed below it is dropped (`GROUP_BELOW_FLOOR`) and is owed to nobody
   * who joined above it. Absent for a DM and a public group.
   */
  logAt?: { rev: number; entryHash: string };
  /**
   * What the server's row used to say of a message and no server row says any
   * more: the content type, the message it replies to, and the descriptors a
   * receiver renders a placeholder from (content ids, sizes, mime types —
   * mentions too). A DM and a PRIVATE group have no such row, so
   * they travel sealed with the text, readable by the members alone: required
   * there (a private group's event without it is refused, groupEventApplier
   * `GROUP_EVENT_MALFORMED`). Absent for a public group, whose row the server
   * keeps.
   */
  meta?: DmMessageMeta;
  /**
   * A GROUP message's author, drawable at once: the sender's CARD-tier profile key
   * of its current epoch, in every message and every edit of a private and of a
   * public group. A newcomer reading any message of the history, in any order,
   * holds the key that opens its author's name and picture — nothing else has to
   * arrive first, and no phone of the author has to be running.
   *
   * THE CARD TIER AND NEVER THE FULL ONE. A group message is one ciphertext for
   * every member, a co-member the sender blocked (or that blocked the sender)
   * among them, and the audience table gives such a co-member the card at most.
   * The reader stores it as the card key of the message's AUTHENTICATED sender
   * whatever else the body says (`ProfileDistribution.receiveMessageCardKey`).
   *
   * NEVER IN A DM. The two sides of a DM hold each other's full key through the
   * grant the conversation itself causes; a key inside a DM body would only be a
   * second way to plant one. `encodeDmMessage` refuses to seal it and
   * `readDmEvent` refuses a DM that carries it.
   */
  profileKey?: MessageProfileKey;
}

/** The sender's card key as a group message carries it (`MessageBody.profileKey`). */
export interface MessageProfileKey {
  /** The epoch of the sender's profile key: a u32 of at least 1. */
  epoch: number;
  /** The card tier's key of that epoch: exactly 32 bytes. */
  key: Uint8Array;
}

/** A DM's or a private group message's row fields, inside its seal (`MessageBody.meta`). */
export interface DmMessageMeta {
  contentType: string;
  replyToMessageId: string | null;
  /** The descriptors JSON exactly as the row holds it, or null. */
  metadata: string | null;
}

const CONTENT_TYPES: ReadonlySet<string> = new Set(["TEXT", "IMAGE", "VIDEO", "AUDIO", "FILE"]);

export class MessageBodyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MessageBodyError";
  }
}

/**
 * A body this device will not SEND: past one of the maxima the message ceiling
 * is derived from (`scripts/wire-sizes-codegen.mjs`). Refused at the
 * tap, by name, before anything is sealed — a body past them would be refused
 * by `message-create` for good, after it was queued. Only the send path asks:
 * a body that ARRIVED is stored as the sender sealed it.
 */
export class MessageBodyOverBoundError extends Error {
  readonly code = "message_body.over_bound";
  constructor(
    readonly what:
      | "text"
      | "link_preview"
      | "attachments"
      | "attachment_id"
      | "attachment_key"
      | "attachment_name",
    detail: string,
  ) {
    super(`message_body.over_bound: ${what}: ${detail}`);
    this.name = "MessageBodyOverBoundError";
  }
}

// What one attachment's entry may hold, as the ceiling counts it: an id no
// longer than a UUID (`generateUUID`), a key no longer than a 32-byte key in hex
// (`AttachmentManager`), each in an alphabet JSON writes one byte per character.
const ATTACHMENT_ID = /^[A-Za-z0-9-]{1,36}$/;
const FILE_KEY = /^[A-Za-z0-9+/=_-]{1,64}$/;

/**
 * The most a file's name may weigh in the body, as JSON in UTF-8 bytes (its
 * quotes and escapes included): what the message ceiling counts for each
 * attachment (`tests/specs/message-limits.test.ts` builds the worst body with
 * it). A name longer than any file system keeps — 255 bytes — with room for
 * the escapes a name of odd characters costs.
 */
export const ATTACHMENT_NAME_MAX_JSON_BYTES = 1024;

/** A file name as the body carries it: its JSON, in UTF-8 bytes. */
export function attachmentNameBytes(name: string): number {
  return utf8.encode(JSON.stringify(name)).length;
}

/** The link preview as the body carries it: its JSON, in UTF-8 bytes. */
export function linkPreviewBytes(preview: Record<string, unknown>): number {
  return utf8.encode(JSON.stringify(preview)).length;
}
const utf8 = new TextEncoder();

/**
 * Throws `MessageBodyOverBoundError` unless `body` is within the maxima the
 * message ceiling is derived from: at most `WIRE_MESSAGE_MAX_CHARS` UTF-16 units
 * of text (the composer's count), a link preview of at most
 * `WIRE_LINK_PREVIEW_MAX_BYTES` as JSON, at most `WIRE_MESSAGE_MAX_ATTACHMENTS`
 * attachment keys, each id no longer than a UUID, each key no longer than a
 * 32-byte key in hex, and each file name at most `ATTACHMENT_NAME_MAX_JSON_BYTES`.
 */
export function requireSendableBody(body: MessageBody): void {
  if (body.text.length > WIRE_MESSAGE_MAX_CHARS) {
    throw new MessageBodyOverBoundError(
      "text",
      `${body.text.length} characters, the most is ${WIRE_MESSAGE_MAX_CHARS}`,
    );
  }
  if (body.linkPreview) {
    const bytes = linkPreviewBytes(body.linkPreview);
    if (bytes > WIRE_LINK_PREVIEW_MAX_BYTES) {
      throw new MessageBodyOverBoundError(
        "link_preview",
        `${bytes} bytes, the most is ${WIRE_LINK_PREVIEW_MAX_BYTES}`,
      );
    }
  }
  const entries = Object.entries(body.attachmentKeys ?? {});
  if (entries.length > WIRE_MESSAGE_MAX_ATTACHMENTS) {
    throw new MessageBodyOverBoundError(
      "attachments",
      `${entries.length} attachments, the most is ${WIRE_MESSAGE_MAX_ATTACHMENTS}`,
    );
  }
  for (const [id, entry] of entries) {
    if (!ATTACHMENT_ID.test(id)) {
      throw new MessageBodyOverBoundError("attachment_id", `${id} is not an attachment id`);
    }
    if (
      !FILE_KEY.test(entry.key) ||
      (entry.thumbnailKey !== undefined && !FILE_KEY.test(entry.thumbnailKey))
    ) {
      throw new MessageBodyOverBoundError(
        "attachment_key",
        `attachment ${id}: a key past 64 characters, or outside its alphabet`,
      );
    }
    if (entry.caps !== undefined) requireSealableCaps(entry.caps, FETCH_CAPS_PER_FILE);
    if (entry.thumbCaps !== undefined) {
      requireSealableCaps(entry.thumbCaps, FETCH_CAPS_PER_THUMBNAIL);
    }
    if (
      entry.name !== undefined &&
      attachmentNameBytes(entry.name) > ATTACHMENT_NAME_MAX_JSON_BYTES
    ) {
      throw new MessageBodyOverBoundError(
        "attachment_name",
        `attachment ${id}: a name of ${attachmentNameBytes(entry.name)} bytes, the most is ${ATTACHMENT_NAME_MAX_JSON_BYTES}`,
      );
    }
  }
}

const BODY_KEYS: ReadonlySet<string> = new Set([
  "text",
  "link_preview",
  "attachment_keys",
  "position",
  "log_at",
  "meta",
  "profile_key",
]);

/**
 * The card key exactly as the wire writes it, or a `MessageBodyError`. One rule
 * for the writer and the reader, so a body this build seals is one it reads.
 */
function requireProfileKey(k: { epoch: unknown; key: unknown }): asserts k is MessageProfileKey {
  try {
    assertEpoch(k.epoch as number, "message body profile key");
  } catch {
    throw new MessageBodyError("message body profile key has an epoch that is not one");
  }
  // MUTATION: the length unchecked — a 16-byte or a 4 KiB "key" is sealed, and read,
  //   as a card key.
  if (!(k.key instanceof Uint8Array) || k.key.length !== PROFILE_KEY_BYTES) {
    throw new MessageBodyError(
      `message body profile key is not a key of ${PROFILE_KEY_BYTES} bytes`,
    );
  }
}

/**
 * The key's bytes from the canonical base64 that writes them, and from no other
 * text; their number is `requireProfileKey`'s to judge.
 */
function profileKeyBytes(text: unknown): Uint8Array {
  if (typeof text !== "string") {
    throw new MessageBodyError("message body profile key has a key that is not text");
  }
  const bytes = fromBase64(text);
  // One text per key: a second spelling of the same bytes (no padding, characters a
  // lenient decoder skips) would be two different bodies carrying one key.
  // MUTATION: the spelling unchecked — one key is written two ways.
  if (toBase64(bytes) !== text) {
    throw new MessageBodyError("message body profile key has a key that is not base64");
  }
  return bytes;
}

function requireMeta(meta: DmMessageMeta): void {
  if (typeof meta.contentType !== "string" || !CONTENT_TYPES.has(meta.contentType)) {
    throw new MessageBodyError("message body meta has an unknown content type");
  }
  if (
    meta.replyToMessageId !== null &&
    (typeof meta.replyToMessageId !== "string" || meta.replyToMessageId === "")
  ) {
    throw new MessageBodyError("message body meta has a reply id that is not one");
  }
  if (meta.metadata !== null && typeof meta.metadata !== "string") {
    throw new MessageBodyError("message body meta has metadata that is not text");
  }
}

/**
 * A position as the author's clock writes it: a positive safe integer (ms × 1024
 * + counter, `dmClock.ts`). Anything else is a body this build does not read.
 */
function requireLogAt(at: { rev: unknown; entryHash: unknown }): void {
  if (typeof at.rev !== "number" || !Number.isSafeInteger(at.rev) || at.rev < 0) {
    throw new MessageBodyError("message body log position has a rev that is not one");
  }
  if (typeof at.entryHash !== "string" || !/^[0-9a-f]{64}$/.test(at.entryHash)) {
    throw new MessageBodyError("message body log position has an entry hash that is not one");
  }
}

export function isAuthorPosition(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/**
 * An entry as the wire writes it: the keys and the name as they always were
 * (camelCase `thumbnailKey`, kept byte for byte), the caps in the server's
 * names (`caps`, `thumb_caps`) when the entry has them. No expiry: a stored
 * file's caps live as long as the file.
 */
function wireKeyEntry(entry: AttachmentKeyEntry): Record<string, unknown> {
  const { caps, thumbCaps, ...keys } = entry;
  if (caps === undefined) return keys;
  return {
    ...keys,
    caps,
    ...(thumbCaps !== undefined ? { thumb_caps: thumbCaps } : {}),
  };
}

/**
 * The fields an entry may carry. `caps_expire_min` is an older build's: its caps
 * opened a content id, which nothing downloads any more — read as no caps
 * (`readWireCaps`, `CONTENT_ID_CAPS_FIELD`), never as an unknown field that
 * would make the whole message unreadable.
 */
const KEY_ENTRY_FIELDS: ReadonlySet<string> = new Set([
  "key",
  "thumbnailKey",
  "name",
  "caps",
  "thumb_caps",
  CONTENT_ID_CAPS_FIELD,
]);

export function encodeMessageBody(body: MessageBody): string {
  const wire: Record<string, unknown> = { text: body.text };
  if (body.linkPreview) wire.link_preview = body.linkPreview;
  if (body.attachmentKeys && Object.keys(body.attachmentKeys).length > 0) {
    wire.attachment_keys = Object.fromEntries(
      Object.entries(body.attachmentKeys).map(([id, entry]) => [id, wireKeyEntry(entry)]),
    );
  }
  if (body.position !== undefined) {
    if (!isAuthorPosition(body.position)) {
      throw new MessageBodyError(`position ${String(body.position)} is not an author position`);
    }
    wire.position = body.position;
  }
  if (body.logAt !== undefined) {
    requireLogAt(body.logAt);
    wire.log_at = { rev: body.logAt.rev, entry_hash: body.logAt.entryHash };
  }
  if (body.meta !== undefined) {
    requireMeta(body.meta);
    wire.meta = {
      content_type: body.meta.contentType,
      reply_to: body.meta.replyToMessageId,
      metadata: body.meta.metadata,
    };
  }
  if (body.profileKey !== undefined) {
    requireProfileKey(body.profileKey);
    wire.profile_key = { epoch: body.profileKey.epoch, key: toBase64(body.profileKey.key) };
  }
  return JSON.stringify(wire);
}

/**
 * Read a body back.
 *
 * Strict: a body this cannot read exactly is a message from a build that
 * encodes them differently, and rendering "whatever parsed" would show the
 * user a message that is not the one that was sent.
 */
export function decodeMessageBody(json: string): MessageBody {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new MessageBodyError("message body is not valid JSON");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new MessageBodyError("message body is not an object");
  }
  // An exact key set: a field this build does not know is a body it
  // does not read, not one to render with the field ignored.
  for (const key of Object.keys(raw)) {
    if (!BODY_KEYS.has(key)) throw new MessageBodyError(`message body has an unknown field ${key}`);
  }
  const b = raw as {
    text?: unknown;
    link_preview?: unknown;
    attachment_keys?: unknown;
    /** The author's clock position of this version (`dmClock.ts`): a DM's order; none in a group. */
    position?: unknown;
    log_at?: unknown;
    meta?: unknown;
    profile_key?: unknown;
  };
  if (typeof b.text !== "string") {
    throw new MessageBodyError("message body has no text");
  }

  const body: MessageBody = { text: b.text };

  if (b.link_preview !== undefined) {
    if (typeof b.link_preview !== "object" || b.link_preview === null) {
      throw new MessageBodyError("message body has a link preview that is not an object");
    }
    body.linkPreview = b.link_preview as Record<string, unknown>;
  }

  if (b.attachment_keys !== undefined) {
    if (typeof b.attachment_keys !== "object" || b.attachment_keys === null) {
      throw new MessageBodyError("message body has attachment keys that are not an object");
    }
    const keys: Record<string, AttachmentKeyEntry> = {};
    for (const [id, value] of Object.entries(b.attachment_keys as Record<string, unknown>)) {
      const entry = value as {
        key?: unknown;
        thumbnailKey?: unknown;
        name?: unknown;
      } & Record<string, unknown>;
      if (typeof entry?.key !== "string" || entry.key === "") {
        // A file whose key cannot be read is a file that will never open. Half
        // a key set is worse than none: it renders some attachments and leaves
        // the others as permanent placeholders with no explanation.
        throw new MessageBodyError(`attachment ${id} has no key`);
      }
      if (entry.name !== undefined && typeof entry.name !== "string") {
        throw new MessageBodyError(`attachment ${id} has a name that is not text`);
      }
      // An exact key set, as for the body: a cap field this build does not
      // know is an entry it does not read.
      const unknownField = Object.keys(entry).find(k => !KEY_ENTRY_FIELDS.has(k));
      if (unknownField !== undefined) {
        throw new MessageBodyError(`attachment ${id} has an unknown field ${unknownField}`);
      }
      let caps: FetchCaps | null;
      try {
        caps = readWireCaps(entry);
      } catch (err) {
        throw new MessageBodyError(
          `attachment ${id} has fetch caps that are not ones: ${(err as Error).message}`,
        );
      }
      keys[id] = {
        key: entry.key,
        ...(typeof entry.thumbnailKey === "string" ? { thumbnailKey: entry.thumbnailKey } : {}),
        ...(entry.name !== undefined ? { name: entry.name } : {}),
        ...(caps ?? {}),
      };
    }
    body.attachmentKeys = keys;
  }

  if (b.position !== undefined) {
    if (!isAuthorPosition(b.position)) {
      throw new MessageBodyError("message body has a position that is not an author position");
    }
    body.position = b.position;
  }

  if (b.log_at !== undefined) {
    const at = b.log_at as { rev?: unknown; entry_hash?: unknown } | null;
    if (typeof at !== "object" || at === null || Object.keys(at).length !== 2) {
      throw new MessageBodyError("message body log position is not one");
    }
    requireLogAt({ rev: at.rev, entryHash: at.entry_hash });
    body.logAt = { rev: at.rev as number, entryHash: at.entry_hash as string };
  }

  if (b.meta !== undefined) {
    const m = b.meta as { content_type?: unknown; reply_to?: unknown; metadata?: unknown } | null;
    if (
      typeof m !== "object" ||
      m === null ||
      Array.isArray(m) ||
      Object.keys(m).some(k => k !== "content_type" && k !== "reply_to" && k !== "metadata")
    ) {
      throw new MessageBodyError("message body has a meta that is not one");
    }
    const meta = {
      contentType: m.content_type as string,
      replyToMessageId: m.reply_to as string | null,
      metadata: m.metadata as string | null,
    };
    requireMeta(meta);
    body.meta = meta;
  }

  if (b.profile_key !== undefined) {
    const k = b.profile_key as { epoch?: unknown; key?: unknown } | null;
    // An exact inner key set, as for the body: `epoch` and `key`, both, nothing else.
    // MUTATION: the set unchecked — a `tier` beside the key is dropped without a word,
    //   where a later build might honour it.
    if (
      typeof k !== "object" ||
      k === null ||
      Array.isArray(k) ||
      Object.keys(k).length !== 2 ||
      !("epoch" in k) ||
      !("key" in k)
    ) {
      throw new MessageBodyError("message body has a profile key that is not one");
    }
    const profileKey = { epoch: k.epoch, key: profileKeyBytes(k.key) };
    requireProfileKey(profileKey);
    body.profileKey = profileKey;
  }

  return body;
}
