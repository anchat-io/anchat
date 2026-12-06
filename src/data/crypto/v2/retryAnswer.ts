/**
 * What a group message's author sends a member who asked for it again: never the plaintext — the chain step's message key,
 * with what the member needs to check it opens the signed ciphertext it
 * already holds, and nothing else. Sealed pairwise to the asking device, so
 * it is authenticated as the author device's, as a sender-key distribution is.
 */

import { openLabelled, sealLabelled } from "./boundPlaintext";
import { canonicalBytes, parseCanonical } from "./canonical";

/**
 * v2: a labelled control-plane
 * plaintext like the others — the cipher suite is sealed beside the label and
 * the whole sits in the sealed layer at the suite's control size.
 */
const LABEL_GROUP_MESSAGE_KEY = "anchat-group-message-key-v2";

interface GroupMessageKeyAnswer {
  conversationId: string;
  messageId: string;
  versionId: string;
  /** The group state the author sealed under — a link of the member's verified chain. */
  groupStateHash: Uint8Array;
  epoch: number;
  senderUserId: string;
  senderDeviceId: string;
  messageNumber: number;
  messageKey: Uint8Array;
  /** The author's signing key for that (device, epoch) chain. */
  signingPublic: Uint8Array;
}

export class RetryAnswerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RetryAnswerError";
  }
}

const dec = new TextDecoder("utf-8", { fatal: true });

/** `suite`: the suite of the pairwise session the answer is sealed in. */
export function encodeGroupMessageKeyAnswer(a: GroupMessageKeyAnswer, suite: number): Uint8Array {
  return sealLabelled(
    LABEL_GROUP_MESSAGE_KEY,
    canonicalBytes([
      a.conversationId,
      a.messageId,
      a.versionId,
      a.groupStateHash,
      a.epoch,
      a.senderUserId,
      a.senderDeviceId,
      a.messageNumber,
      a.messageKey,
      a.signingPublic,
    ]),
    suite,
  );
}

/**
 * Strict: the sealed layer and its label and suite first (their own errors,
 * `openLabelled`), then exactly ten frames, keys of their exact lengths.
 */
export function decodeGroupMessageKeyAnswer(
  bytes: Uint8Array,
  sessionSuite: number,
): GroupMessageKeyAnswer {
  const payload = openLabelled(bytes, LABEL_GROUP_MESSAGE_KEY, sessionSuite);
  let f: Uint8Array[];
  try {
    f = parseCanonical(payload);
  } catch (err) {
    throw new RetryAnswerError(err instanceof Error ? err.message : String(err));
  }
  if (f.length !== 10) {
    throw new RetryAnswerError(`not a ${LABEL_GROUP_MESSAGE_KEY} plaintext`);
  }
  if (f[3].length !== 32 || f[8].length !== 32 || f[9].length !== 32) {
    throw new RetryAnswerError("a hash or key of the wrong length");
  }
  return {
    conversationId: text(f[0]),
    messageId: text(f[1]),
    versionId: text(f[2]),
    groupStateHash: f[3],
    epoch: u32(f[4]),
    senderUserId: text(f[5]),
    senderDeviceId: text(f[6]),
    messageNumber: u32(f[7]),
    messageKey: f[8],
    signingPublic: f[9],
  };
}

function text(b: Uint8Array): string {
  try {
    return dec.decode(b);
  } catch {
    throw new RetryAnswerError("a field is not UTF-8");
  }
}

function u32(b: Uint8Array): number {
  const s = text(b);
  // `canonicalBytes` writes a number as its decimal string: exactly that form.
  if (!/^(0|[1-9][0-9]{0,9})$/.test(s) || Number(s) > 0xffffffff) {
    throw new RetryAnswerError(`${s} is not a u32`);
  }
  return Number(s);
}
