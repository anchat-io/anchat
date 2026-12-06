/**
 * The one place that answers "what key opens this attachment?".
 *
 * TWO ERAS, AND THE ROW SAYS WHICH ONE IT BELONGS TO
 *
 * A v1 / group attachment stores its file key WRAPPED with the conversation
 * key: the key has to be fetched, it has a version, and this device may not
 * hold that version. A v2 direct attachment stores the file key SEALED under
 * this device's own Keychain key — it arrived inside the message's per-device
 * ciphertext (`messageBody`), so nothing wraps it, there is no
 * conversation key in existence for it, and asking for one would mint a group
 * key for a conversation that does not have one.
 *
 * Which era a row belongs to is read from the ROW — the seal announces itself
 * — never from a column that could disagree with the bytes next to it.
 *
 * It lives here rather than in each bubble because there are six download
 * paths (image, video, document, grid, voice memo, context-menu save) and a
 * seventh will be written eventually. Six copies of a key decision is how one
 * of them ends up on the wrong branch, showing "ask another member to open
 * this chat" for a DM that has no members to ask.
 */

import { isSealedMessageContent } from "@/data/crypto/v2/secretStore";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";

/**
 * Stands in for "this device can open it, and nothing wraps the key".
 *
 * The voice-memo path carries a `conversationKey: string | null` through props
 * and state, where null has always meant "cannot decrypt". A v2 direct memo is
 * openable AND has no conversation key, which that type cannot express — so
 * rather than let a playable memo read as unplayable, the gate carries this
 * marker and the download resolves the real keys itself.
 */
export const SEALED_KEY_SENTINEL = "__anchat_sealed__";

interface ResolvedAttachmentKeys {
  /** What `downloadAttachment` needs as its key argument. */
  fileKey: string;
  /** What wraps it, or null when `fileKey` already IS the file key. */
  conversationKey: string | null;
}

/**
 * Null means this device cannot open the attachment — a group key version it
 * never received. It is NOT an error: the bubble renders a "missing key"
 * state. A v2 row that fails to unseal THROWS instead, because that is a wrong
 * wrap key or an altered row, and neither is "you were not sent the key".
 */
export async function resolveAttachmentKeys(
  attachment: { encryption_key?: string | null; key_version?: number },
  conversationId: string,
  userId: string,
): Promise<ResolvedAttachmentKeys | null> {
  const stored = attachment.encryption_key ?? "";
  if (isSealedMessageContent(stored)) {
    return {
      fileKey: await getLocalFirstInfra().directCrypto.openAttachmentKey(stored),
      conversationKey: null,
    };
  }
  // NOT SEALED means it was written by the v1 stack, whose conversation key no
  // longer exists anywhere. Null is the honest answer and the bubble already
  // renders it as "missing key" — the same state a member saw for a key version
  // they were never granted. Nothing can open these rows, and pretending
  // otherwise would only move the failure somewhere less legible.
  return null;
}
