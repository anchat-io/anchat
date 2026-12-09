/**
 * What every message-domain ciphertext carries inside.
 *
 * EVERY PLAINTEXT SAYS WHAT IT IS
 *
 * A pairwise session carries more than messages: sender-key distributions,
 * archive key shares, call frames, the session confirm. Each was told apart by
 * its JSON shape alone, so a payload sealed for one purpose could be offered to
 * a reader of another and stand a chance of being read. Each now starts with
 * its own label, framed by `canonicalBytes`, and its reader checks the label
 * before it parses anything else.
 *
 * A MESSAGE BODY IS BOUND TO ITS MESSAGE
 *
 * The AEAD here (XSalsa20-Poly1305) takes no associated data, and the body
 * named nothing: a server could deliver message A's envelope under message B's
 * id, and it opened. So the body now carries the fields a reader checks it
 * against — sender, conversation, message, version, purpose, the version's
 * time, and for a direct message the devices the sender meant it for and the
 * roster versions it sealed against. All are known when the sealer seals, and
 * all are inside the authenticated plaintext, which gives the binding
 * associated data would without a new cipher suite.
 *
 * A mismatch is tamper (`bound-field-mismatch`): the caller commits nothing,
 * so the genuine message an envelope was taken from can still open where it
 * belongs.
 */

import {
  ACCEPTED_SESSION_SUITES,
  CURRENT_SUITE,
  requireSameSuite,
  requireSessionSuite,
  sessionSuiteByte,
  suiteSpec,
  type SuiteReader,
  UnsupportedSuiteError,
} from "./cipherSuite";
import { canonicalBytes, parseCanonical } from "./canonical";
import { decodeMessageBody, encodeMessageBody, type MessageBody } from "./messageBody";
import { ControlTooLargeError, controlProfile, type PaddingProfile } from "./padding";
import { openControlLayer, openLayer, sealLayer, UnknownSealedExtensionError } from "./sealedLayer";
import { toHex } from "../utils/encoding";
import { randomBytes } from "@/data/crypto/core";

/**
 * v2: every plaintext carries its
 * cipher suite as the field after the label, and sits in the sealed layer
 * (padded, with its extension slot). A v1 plaintext is refused by its label.
 */
export const LABEL_MESSAGE_BODY = "anchat-message-body-v2";
export const LABEL_SENDER_KEY_DISTRIBUTION = "anchat-sender-key-distribution-v2";
/**
 * The suite a sender-key distribution names. It is never sealed in a session's
 * envelope by itself: it rides INSIDE its carrier (`group.sender-key`), and the
 * carrier names the suite of the session it is sealed in. The distribution
 * is a sender-key context object, which keeps suite 1, on both sides.
 */
export const SENDER_KEY_DISTRIBUTION_SUITE = CURRENT_SUITE.id;
export const LABEL_ARCHIVE_KEY_SHARE = "anchat-archive-key-share-v2";
export const LABEL_CALL_FRAME = "anchat-call-frame-v2";
export const LABEL_SESSION_CONFIRM = "anchat-session-confirm-v2";

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

export class BoundPlaintextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BoundPlaintextError";
  }
}

/**
 * Is this the reader being too old rather than the body being wrong? A suite or
 * a sealed extension this build does not know is intact, addressed correctly
 * and will open on a newer build: it travels as itself, never as a tamper
 * verdict or a decrypt failure.
 */
export function isUnreadableByThisBuild(err: unknown): boolean {
  return err instanceof UnsupportedSuiteError || err instanceof UnknownSealedExtensionError;
}

/** The two names a body this build is too old to read is refused by. */
export type UnreadableByThisBuild = "unsupported-suite" | "unsupported-extension";

/**
 * `isUnreadableByThisBuild` as a verdict a reader returns for ONE row: the suite
 * this build does not know, or the sealed extension, named apart from each other
 * and from a malformed body. Null for any other error, which the caller handles
 * as it was (a tamper verdict, or a fault of this device rethrown).
 */
export function unreadableByThisBuild(
  err: unknown,
): { reason: UnreadableByThisBuild; detail: string } | null {
  if (err instanceof UnsupportedSuiteError) {
    return { reason: "unsupported-suite", detail: `suite ${err.suite}` };
  }
  if (err instanceof UnknownSealedExtensionError) {
    return { reason: "unsupported-extension", detail: `sealed extension ${err.type}` };
  }
  return null;
}

/**
 * The labels whose plaintext is padded as CONTENT (Padmé, 1 KiB floor), not at
 * the control size. A call frame: the relay that delivers it reads its type in
 * the clear (`signaling-relay`), so a size that hid the type would hide it from
 * nobody, and a control size would only make every ICE candidate as large as
 * the largest SDP. Every other label is control-plane, where the existence of
 * the message is the secret.
 *
 * ONE table, read by the sealer and the opener alike, so they cannot disagree
 * about a label's profile.
 */
const CONTENT_PROFILE_LABELS: ReadonlySet<string> = new Set([
  LABEL_CALL_FRAME,
  // A private group's log controls that carry a signed link or roster links:
  // a removal notice's link (~70 B per member, up to 256), a rejoin request's claim with its
  // roster links, a relayed leave's link. Sized as content and carried in as many deposit
  // classes as they need; the deposit's own classes still hide the event's kind. The others
  // (an invitation, a slot notice, a secret) carry a few fixed fields and stay control-sized.
  "anchat-glog.notice-v1",
  // An invitation: it carries the inviter's door, whose token alone is up to
  // 586 characters, and at that size it is 1359 bytes of payload — past suite 2's control
  // capacity (1022). Content-sized, a Padmé bucket: the accepted size leak.
  "anchat-glog.invite-v1",
  "anchat-group.rejoin-request-v1",
  "anchat-group.leave-request-v1",
  // A rejoin ask: as a re-announce to an account back from a full recovery it carries
  // the admin's door (a token up to 586 characters) and the admin key's signature — 1137 bytes at
  // the worst door, past suite 2's control capacity (1017). Content-sized, as an invitation is;
  // a plain ask (the log id alone) rides the same label, so the two are one size class.
  "anchat-group.rejoin-ask-v1",
  // A sender key's carrier: its distribution inside is already a control-sized
  // labelled plaintext (2048), so the carrier's own size is always the same, and
  // wrapped at the control size again it could never fit.
  "anchat-group.sender-key-v1",
  // A file's fresh fetch caps, the answer to a caps-want: 4 caps for
  // the file and 2 for its thumbnail, each a gateway token of ~410 characters measured from Orama
  // 0.4.5 (`capability.MintFetch`: base64url of its claims — namespace, CID, a sealed revocation
  // tag, id, times — a dot, and a 43-character MAC) and up to `FETCH_CAP_MAX_CHARS` (512): 2.5 to
  // 3.2 KB, which no control size holds. Content-sized, it rides the deposit's first class (12 KiB)
  // like every control; split in pieces it would be three events for one answer.
  "anchat-dm-attachment.caps-v1",
  // A member's key want and its author's answer: the want names up to 200 message
  // numbers that wait (~1.2 KB, past suite 2's control capacity), the answer up to 200 message
  // keys (~10 KB). Content-sized; the deposit's classes still hide the event's kind.
  "anchat-group.key-want-v1",
  "anchat-group.message-keys-v1",
  // A part of the history keys an own device hands a device added to the account: up to
  // about 490 keys, a part bounded to the most classes one deposit spans
  // (`ARCHIVE_KEY_PART_MAX_LAYER_BYTES`). Content-sized, as the message keys above.
  "anchat-dm-archive.keys-v1",
]);

/**
 * Whether a labelled plaintext under `label` is padded as content (Padmé) rather than
 * at the control size: THE one rule, read by every sealer and opener of a labelled
 * layer (`sealLabelled`, `openLabelled`, the DM event layer). A second copy of it in
 * the DM layer made a content-sized group invitation unreadable to its invitee.
 */
export function isContentProfileLabel(label: string): boolean {
  return label === LABEL_MESSAGE_BODY || CONTENT_PROFILE_LABELS.has(label);
}

/**
 * What a sealer hands the session layer: the plaintext, or a function of the
 * suite of the session it is sealed in ("a mixed pair"). A
 * fan-out reaches devices whose sessions run different suites, and the labelled
 * plaintext of each envelope names ITS session's suite: the function is called
 * once per session, with that session's suite (`encryptDirectMessage`).
 */
export type SessionPlaintext = Uint8Array | ((suite: number) => Uint8Array);

/**
 * A labelled plaintext under its label and the suite of the session it is sealed
 * in, in the sealed layer: a control-plane payload at THAT SUITE'S control size
 * (`padding.ts`), a call frame as content.
 *
 * `[label, suite, payload]` — the suite is INSIDE the seal, so it is covered by
 * the AEAD that carries it and cannot be stripped or swapped in flight. The
 * writer names the session's suite (every labelled plaintext sealed in a
 * session's envelope is that session's object), never a constant: a caller that
 * does not know its session yet hands a `SessionPlaintext` function instead.
 */
export function sealLabelled(
  label: string,
  payload: Uint8Array | string,
  suite: number,
): Uint8Array {
  const content = canonicalBytes([
    label,
    sessionSuiteByte(suite),
    typeof payload === "string" ? enc.encode(payload) : payload,
  ]);
  if (CONTENT_PROFILE_LABELS.has(label)) return sealLayer(content, "content");
  // THE CONTROL SIZE IS A BOUND, NOT A MINIMUM. Past it the padding would round
  // up to the next multiple, and an envelope of that size is one the limits
  // derived from the control size (the mailbox's, the fan-out calls') do not
  // cover: it would be refused by a server, for good, long after the code that
  // grew the payload shipped. And past the capacity (which keeps the
  // certificate's room) the certificate would move the size when it
  // arrives. Refused here instead, by name, where a spec sees it.
  const controlBytes = controlBytesOf(suite);
  const capacity = controlPayloadCapacity(label, suite);
  if (payloadLength(payload) > capacity) {
    throw new ControlTooLargeError(
      `a ${label} payload of ${payloadLength(payload)} bytes does not fit the control size ` +
        `(${capacity} bytes of ${controlBytes}); chunk it`,
    );
  }
  return sealLayer(content, controlProfile(controlBytes));
}

const payloadLength = (payload: Uint8Array | string): number =>
  typeof payload === "string" ? enc.encode(payload).length : payload.length;

/** The spec of a session suite this build knows. */
function specOf(suite: number) {
  const spec = suiteSpec(sessionSuiteByte(suite));
  if (!spec) throw new UnsupportedSuiteError(suite, "a labelled plaintext");
  return spec;
}

/** The control size of a session suite this build knows. */
function controlBytesOf(suite: number): number {
  return specOf(suite).controlBytes;
}

/**
 * The most a control payload under `label` may be in a session of `suite`: what
 * the control size leaves after the room kept for the sealed-sender certificate
 * (extension type 1) and the framing of the layer and of the labelled
 * plaintext. A writer that chunks a payload (the own-device key bundle) chunks to
 * this.
 */
export function controlPayloadCapacity(label: string, suite: number): number {
  const spec = specOf(suite);
  const extensions = new Uint8Array(spec.controlExtensionsReserveBytes);
  const empty = canonicalBytes([label, sessionSuiteByte(suite), new Uint8Array(0)]);
  // The layer's length field, then `[extensions, content]`, as `sealLayer` frames it.
  const framed = 4 + canonicalBytes([extensions, empty]).length;
  return spec.controlBytes - framed;
}

/**
 * The most a control payload under `label` may be when the session it will be sealed in
 * is not known yet (a DM event is PLANNED under `DM_EVENT_SUITE` and sealed under its
 * session's suite): the SMALLEST capacity over the session suites this build may seal
 * under — its accepted set (a session of any other suite is receive-only). Every
 * planner of a control checks against this, so no seal finds it too large.
 * MUTATION: the plan form's own suite — a control planned under suite 1's 2048 is too
 * large for the suite-2 session it is sealed in.
 */
export function sealableControlCapacity(label: string): number {
  return Math.min(...ACCEPTED_SESSION_SUITES.map(suite => controlPayloadCapacity(label, suite)));
}

/**
 * The payload under `label` — throws for any other label, or any other shape.
 *
 * The suite inside is read before the payload is handed on: an unknown one is
 * `UnsupportedSuiteError`, an absent one `MissingSuiteError`, and one that is not
 * the suite of the session that opened it (`sessionSuite`) is `SuiteMismatchError`
 * (the reader compares the body's suite with its own session's). None of
 * them is a `BoundPlaintextError`: each is a different fact.
 *
 * A control plaintext's size is the one of the suite it is bound to, so the
 * suite is read BEFORE the total is judged (`openControlLayer`): a plaintext
 * under a suite this build does not know is `UnsupportedSuiteError`, never a
 * padding error for a size this build would have guessed.
 */
export function openLabelled(bytes: Uint8Array, label: string, sessionSuite: number): Uint8Array {
  const content = CONTENT_PROFILE_LABELS.has(label)
    ? openLayer(bytes, "content")
    : openControlLayer(bytes, inner => controlProfileOf(inner, label));
  const fields = framed(content);
  if (fields.length !== 3 || text(fields[0], "label") !== label) {
    throw new BoundPlaintextError(`not a ${label} plaintext`);
  }
  const sealed = requireSessionSuite(decimal(text(fields[1], "suite"), "suite"), label);
  // MUTATION: not compared — a suite-1 session carries a plaintext naming suite 2.
  requireSameSuite(label, sessionSuite, sealed);
  return fields[2];
}

/** The control profile of the suite a labelled plaintext's content names. */
function controlProfileOf(content: Uint8Array, label: string): PaddingProfile {
  const fields = framed(content);
  if (fields.length !== 3 || text(fields[0], "label") !== label) {
    throw new BoundPlaintextError(`not a ${label} plaintext`);
  }
  const suite = requireSessionSuite(decimal(text(fields[1], "suite"), "suite"), label);
  const spec = suiteSpec(suite);
  if (!spec) throw new UnsupportedSuiteError(suite, label);
  return controlProfile(spec.controlBytes);
}

/** `openLabelled`, for a payload that is UTF-8 text. */
export function openLabelledText(bytes: Uint8Array, label: string, sessionSuite: number): string {
  return text(openLabelled(bytes, label, sessionSuite), label);
}

/** What a body was sealed as. A resend says so, and says of which kind. */
type BodyPurpose = "message" | "edit" | "resend-message" | "resend-edit";
const PURPOSES: ReadonlySet<string> = new Set(["message", "edit", "resend-message", "resend-edit"]);

export interface BoundFields {
  /**
   * The cipher suite the body was sealed under: in a DM, the suite of the session
   * whose envelope carries it, which the reader compares with its own
   * session's (`boundMismatch`); in a group, suite 1.
   */
  suite: number;
  senderUserId: string;
  conversationId: string;
  messageId: string;
  /** Random, 128 bits, one per version (`mintVersionId`). */
  versionId: string;
  purpose: BodyPurpose;
  /** The sealer's time for this version: the send's, or the edit's. */
  sentAtMs: number;
  /**
   * The devices the sender meant this version for — every target it tried,
   * refused or not. Direct only; empty for a group, whose author records its
   * own.
   */
  addressed: readonly string[];
  /** The roster version the sender held for each addressed account. Direct only. */
  rosterVersions: ReadonlyArray<{ userId: string; version: number }>;
}

export interface BoundBody {
  fields: BoundFields;
  body: MessageBody;
}

const VERSION_ID = /^[0-9a-f]{32}$/;

/** A fresh version id: 128 random bits, hex. Never a clock. */
export function mintVersionId(): string {
  return toHex(randomBytes(16));
}

export function isVersionId(value: unknown): value is string {
  return typeof value === "string" && VERSION_ID.test(value);
}

/**
 * `readSuite` is the WRITER's scope, as `decodeBoundBody`'s is the reader's: a DM
 * body is a session's object (`requireSessionSuite`, the suite of the session it
 * is sealed in), a group's a sender chain's (`requireKnownSuite`, suite 1).
 */
export function encodeBoundBody(
  fields: BoundFields,
  body: MessageBody,
  readSuite: SuiteReader,
): Uint8Array {
  if (!isVersionId(fields.versionId)) {
    throw new BoundPlaintextError(`version id ${fields.versionId} is not 32 hex digits`);
  }
  if (!Number.isSafeInteger(fields.sentAtMs) || fields.sentAtMs < 0) {
    throw new BoundPlaintextError("sent_at_ms must be a non-negative integer");
  }
  const addressed = [...fields.addressed].sort();
  const versions = [...fields.rosterVersions].sort((a, b) =>
    a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0,
  );
  return sealLayer(
    canonicalBytes([
      LABEL_MESSAGE_BODY,
      readSuite(fields.suite, "message body"),
      fields.senderUserId,
      fields.conversationId,
      fields.messageId,
      fields.versionId,
      fields.purpose,
      fields.sentAtMs,
      canonicalBytes(addressed),
      canonicalBytes(versions.flatMap(v => [v.userId, v.version])),
      // Last, so nothing can follow it: `parseCanonical` refuses trailing bytes.
      encodeMessageBody(body),
    ]),
    "content",
  );
}

/**
 * Open a bound body: the sealed layer (`PaddingError`, `SealedLayerError`,
 * `UnknownSealedExtensionError`), then the fields. Throws `BoundPlaintextError`
 * (or `MessageBodyError`) for anything not a bound body, and the suite errors
 * of `cipherSuite.ts` for a suite this build cannot read.
 *
 * `readSuite` is the CALLER's: a message body is a session's object in a DM
 * (`requireSessionSuite`, then compared with the session's own suite by
 * `boundMismatch`) and a sender chain's in a group (`requireKnownSuite`,
 * suite 2 is the scope there), and only the caller knows which it opened. `session-suite-readers.test.ts` holds every call site to it.
 */
export function decodeBoundBody(bytes: Uint8Array, readSuite: SuiteReader): BoundBody {
  const f = framed(openLayer(bytes, "content"));
  if (f.length !== 11 || text(f[0], "label") !== LABEL_MESSAGE_BODY) {
    throw new BoundPlaintextError(`not a ${LABEL_MESSAGE_BODY} plaintext`);
  }
  const suite = readSuite(decimal(text(f[1], "suite"), "suite"), "message body");
  const purpose = text(f[6], "purpose");
  if (!PURPOSES.has(purpose)) throw new BoundPlaintextError(`unknown purpose ${purpose}`);
  const versionId = text(f[5], "version_id");
  if (!isVersionId(versionId)) throw new BoundPlaintextError("version_id is not 32 hex digits");
  const flatVersions = framed(f[9]).map(v => text(v, "roster_versions"));
  if (flatVersions.length % 2 !== 0) {
    throw new BoundPlaintextError("roster_versions is not a list of pairs");
  }
  const rosterVersions: Array<{ userId: string; version: number }> = [];
  for (let i = 0; i < flatVersions.length; i += 2) {
    rosterVersions.push({
      userId: flatVersions[i],
      version: decimal(flatVersions[i + 1], "roster_version"),
    });
  }
  return {
    fields: {
      suite,
      senderUserId: text(f[2], "sender_user_id"),
      conversationId: text(f[3], "conversation_id"),
      messageId: text(f[4], "message_id"),
      versionId,
      purpose: purpose as BodyPurpose,
      sentAtMs: decimal(text(f[7], "sent_at_ms"), "sent_at_ms"),
      addressed: distinct(
        framed(f[8]).map(d => text(d, "addressed")),
        "addressed",
      ),
      rosterVersions,
    },
    body: decodeMessageBody(text(f[10], "body")),
  };
}

/** What a reader expects of the body it opens: the row, or the event, it opens it for. */
interface BoundExpectation {
  /**
   * The suite of the session that opened the body (a DM's), or the
   * group's (suite 1): a body naming another is `suite`, refused.
   */
  suite: number;
  senderUserId: string;
  conversationId: string;
  messageId: string;
  versionId: string;
  purposes: readonly BodyPurpose[];
  /** The version's time as the row shows it: `edited_at` for an edit, `sent_at` otherwise. */
  sentAtMs: number;
}

/**
 * The expectation a row or a delivery sets for a body READ AS A MESSAGE: an
 * edit's body is an edit, the created one is not, and the time the bubble
 * shows is the time the sender bound. A resend sets its own purposes.
 */
export function messageExpectation(of: {
  suite: number;
  senderUserId: string;
  conversationId: string;
  messageId: string;
  versionId: string;
  sentAt: string;
  editedAt: string | null;
}): BoundExpectation {
  return {
    suite: of.suite,
    senderUserId: of.senderUserId,
    conversationId: of.conversationId,
    messageId: of.messageId,
    versionId: of.versionId,
    purposes: of.editedAt ? ["edit"] : ["message"],
    sentAtMs: Date.parse(of.editedAt ?? of.sentAt),
  };
}

/**
 * The expectation for a body sent AGAIN to the device that asked:
 * the same message, version and time as the row it lands on, and a resend's
 * purpose — so a resend can never be read as a new message, nor a message
 * replayed as a resend. `sentAt`/`editedAt` are the version's, as the row (or
 * the delivery a newer version was recorded from) shows them.
 */
export function resendExpectation(of: {
  suite: number;
  senderUserId: string;
  conversationId: string;
  messageId: string;
  versionId: string;
  sentAt: string;
  editedAt: string | null;
}): BoundExpectation {
  return {
    ...messageExpectation(of),
    purposes: of.editedAt ? ["resend-edit"] : ["resend-message"],
  };
}

/** The first field that does not match, or null when the body is the one expected. */
export function boundMismatch(fields: BoundFields, expect: BoundExpectation): string | null {
  // The session's suite against the body's: checked first, as a body under
  // another suite is not read by the rules of this one at all.
  // MUTATION: dropped — a suite-1 session carries a body naming suite 2.
  if (fields.suite !== expect.suite) return "suite";
  if (fields.senderUserId !== expect.senderUserId) return "sender_user_id";
  if (fields.conversationId !== expect.conversationId) return "conversation_id";
  if (fields.messageId !== expect.messageId) return "message_id";
  if (fields.versionId !== expect.versionId) return "version_id";
  if (!expect.purposes.includes(fields.purpose)) return "purpose";
  // The time the bubble shows is the time the sender sealed: a server that
  // moves `sent_at` or `edited_at` moves it away from the body.
  if (fields.sentAtMs !== expect.sentAtMs) return "sent_at";
  return null;
}

function framed(bytes: Uint8Array): Uint8Array[] {
  try {
    return parseCanonical(bytes);
  } catch (err) {
    throw new BoundPlaintextError(err instanceof Error ? err.message : String(err));
  }
}

function text(bytes: Uint8Array, what: string): string {
  try {
    return dec.decode(bytes);
  } catch {
    throw new BoundPlaintextError(`${what} is not UTF-8`);
  }
}

/** A sealed list of devices names each once; a repeat is a body this build does not read. */
function distinct(values: string[], what: string): string[] {
  if (new Set(values).size !== values.length)
    throw new BoundPlaintextError(`${what} repeats an id`);
  return values;
}

function decimal(value: string, what: string): number {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) throw new BoundPlaintextError(`${what} is not an integer`);
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new BoundPlaintextError(`${what} is out of range`);
  return n;
}
