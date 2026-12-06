/**
 * What a v2 group message looks like on the wire.
 *
 * The opposite shape from a direct message, and for the opposite reason. A DM
 * is a fan-out — one envelope per recipient device — because a ratchet exists
 * between two devices. A group body is encrypted ONCE for everyone, and only
 * the KEY is delivered per device. So this carries a single ciphertext
 * and the transport does no addressing at all.
 *
 * THE CONTEXT IS CLEARTEXT, BY NECESSITY AND BY DESIGN
 *
 * A recipient has to know which chain and which message number to derive
 * before it can derive anything, so `group_id`, `epoch`, the sender's ids and
 * the counter travel in the open. That is not a leak being tolerated: the
 * server already knows the conversation and its membership, and the whole
 * context binding exists precisely BECAUSE these fields are visible and therefore
 * forgeable. They are bound into the message key and the signature, so naming
 * a different group, epoch or sender produces something nobody can open and
 * nobody can verify.
 *
 * What is NOT here is the recipient list. A group message says who wrote it,
 * never who reads it.
 */

import { fromBase64, toBase64 } from "../utils/encoding";
import { requireKnownSuite } from "./cipherSuite";
import type { GroupMessage, SenderContext } from "./senderKey";

/** `messages.encryption_version` for a v2 group message. */
export const GROUP_V2_ENCRYPTION_VERSION = 5;

/**
 * The `v` inside the payload — independent of the column. 6: the body under the sender key is bound to its message; a v5 body
 * is not, and is not read.
 */
const PAYLOAD_VERSION = 6;

export class GroupEnvelopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GroupEnvelopeError";
  }
}

export function encodeGroupPayload(message: GroupMessage): string {
  return JSON.stringify({
    type: "group",
    v: PAYLOAD_VERSION,
    suite: message.context.suite,
    group_id: message.context.groupId,
    epoch: message.context.epoch,
    sender_user_id: message.context.senderUserId,
    sender_device_id: message.context.senderDeviceId,
    n: message.context.messageNumber,
    ciphertext: toBase64(message.ciphertext),
    signature: toBase64(message.signature),
  });
}

/**
 * Who wrote a group payload, or null when it is not one this can read. For a
 * decision that must be made before any key is derived (the reader's own
 * device); the reader itself parses strictly and names what is wrong.
 */
export function groupPayloadSender(json: string): { userId: string; deviceId: string } | null {
  let message: GroupMessage;
  try {
    message = parseGroupPayload(json);
  } catch (err) {
    if (err instanceof GroupEnvelopeError) return null;
    throw err;
  }
  return { userId: message.context.senderUserId, deviceId: message.context.senderDeviceId };
}

/**
 * Read one back.
 *
 * Strict, and it throws rather than salvaging: every field here is an input to
 * the key derivation and the signature check, so a payload this cannot read
 * exactly is one whose context cannot be trusted to describe its own
 * ciphertext — and deriving from a guess is how a binding becomes decoration.
 */
export function parseGroupPayload(json: string): GroupMessage {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new GroupEnvelopeError("group payload is not valid JSON");
  }
  if (typeof raw !== "object" || raw === null) {
    throw new GroupEnvelopeError("group payload is not an object");
  }
  const p = raw as Record<string, unknown>;
  if (p.type !== "group") {
    throw new GroupEnvelopeError(`group payload has type ${String(p.type)}`);
  }
  if (p.v !== PAYLOAD_VERSION) {
    throw new GroupEnvelopeError(`unsupported group payload version ${String(p.v)}`);
  }
  // Not wrapped in a GroupEnvelopeError, deliberately — see the same call in
  // directEnvelope. An unreadable suite is a fact about this build, not a fault
  // in the payload, and it must reach the UI as itself.
  const suite = requireKnownSuite(p.suite, "group payload");

  const context: SenderContext = {
    suite,
    groupId: text(p.group_id, "group_id"),
    epoch: count(p.epoch, "epoch"),
    senderUserId: text(p.sender_user_id, "sender_user_id"),
    senderDeviceId: text(p.sender_device_id, "sender_device_id"),
    messageNumber: count(p.n, "n"),
  };
  return {
    context,
    ciphertext: fromBase64(text(p.ciphertext, "ciphertext")),
    signature: fromBase64(text(p.signature, "signature")),
  };
}

/** True when a stored `encrypted_content` is a v2 group message. */
export function isGroupV2Payload(encryptedContent: string): boolean {
  // Never throws: deciding WHICH reader a row needs must not depend on the row
  // being valid for that reader — and it does NOT look at the suite, for the
  // reason spelled out in `isDirectV2Payload`. A row this build cannot decrypt
  // still belongs to this reader, which is the only one that can say why.
  if (!encryptedContent.startsWith("{")) return false;
  try {
    const raw = JSON.parse(encryptedContent) as { type?: unknown; v?: unknown };
    return raw?.type === "group" && raw?.v === PAYLOAD_VERSION;
  } catch {
    return false;
  }
}

function text(value: unknown, what: string): string {
  if (typeof value !== "string" || value === "") {
    throw new GroupEnvelopeError(`group payload ${what} must be a non-empty string`);
  }
  return value;
}

function count(value: unknown, what: string): number {
  if (!Number.isInteger(value) || (value as number) < 0) {
    throw new GroupEnvelopeError(`group payload ${what} must be a non-negative integer`);
  }
  return value as number;
}
