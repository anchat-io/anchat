/**
 * Opening one archive message.
 *
 * Two outcomes that both mean "not yet", and they must not be confused:
 *
 *   - `awaiting-key` — this device does not hold the key the message names.
 *     RETRYABLE, and the remedy is specific: post a want for that key id, and
 *     any member holding it answers. This is the ordinary state for a member
 *     scrolling into history they have not read before, so it is not a failure
 *     and must not be reported as one.
 *   - `unknown-signer` — we hold the key, but not the credential of the device
 *     that signed. Also retryable, by a different route: the roster or the
 *     membership chain, not the key delivery. Told apart because asking for a
 *     key we already have would loop forever while the real gap stayed open.
 *
 * And the ones that mean "no":
 *
 *   - `refused` — the signature did not verify, or the body did not open under
 *     a key whose id matched. Something is wrong and it must be visible.
 *   - `sender-mismatch` — the payload names another signer than the account its
 *     row is filed under: refused before anything is looked up.
 *   - `archive-payload-malformed` — the bytes are not an archive message at
 *     all; `unsupported-suite` — they name a suite this build cannot read. The
 *     parser's verdicts, returned as they came: the payload is a peer's, so
 *     reading it never throws, and one bad row stops no
 *     other.
 *
 * THERE IS NO `retired-epoch` HERE, AND ITS ABSENCE IS THE POINT. In a group,
 * a key that rotated away is gone from the sender too, so an old message is
 * permanently unreadable and the UI says so. An archive key is never retired
 * and never deleted: a message this device cannot open today is one it can open
 * as soon as someone hands over the key. Nothing in this path is ever final
 * except a refusal.
 */

import type { ArchiveKeyRepository } from "@/data/repositories/ArchiveKeyRepository";
import { openArchiveMessage, type ArchiveKey } from "@/data/crypto/v2/archiveKey";
import { parseArchivePayload, type ArchivePayloadRefusal } from "@/data/crypto/v2/archiveEnvelope";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";

interface ReceiveArchiveMessageInput {
  /** The `encrypted_content` as it arrived. */
  payload: string;
  conversationId: string;
  /**
   * The account the row is filed under (`messages.sender_id`). The payload's
   * signer must be it; compared BEFORE the key or the signer is looked up,
   * so a row naming an account this device has not pinned is
   * refused, not left `unknown-signer` asking for that account's roster at
   * every pass.
   */
  rowSenderUserId: string;
}

interface ReceiveArchiveMessageDeps {
  keys: Pick<ArchiveKeyRepository, "find">;
  /** Opens a stored key. Sealing lives where the wrap key is, not here. */
  openSealedKey: (sealed: string) => Uint8Array;
  /**
   * The Ed25519 public key of a member's ACCOUNT, pinned locally.
   *
   * Resolved by the caller rather than fetched here, because this module is
   * meant to run without a network — and because a key fetched at read time
   * would be a key the server chose, which is the substitution the pinning
   * exists to refuse.
   */
  signerPublicKey: (userId: string) => Promise<Uint8Array | null>;
}

type ReceiveArchiveMessageResult =
  | {
      ok: true;
      plaintext: Uint8Array;
      /** Which member's device wrote it — authenticated by the signature. */
      senderUserId: string;
      senderDeviceId: string;
      /** The suite the payload declared, which the key and the signature were bound to. */
      suite: number;
    }
  | {
      ok: false;
      reason: "awaiting-key";
      /** Exactly what a want needs. */
      keyId: Uint8Array;
    }
  | { ok: false; reason: "unknown-signer"; senderUserId: string; senderDeviceId: string }
  /** The payload names another signer than the account its row is filed under. Final. */
  | { ok: false; reason: "sender-mismatch"; signedUserId: string }
  | { ok: false; reason: "refused"; detail: string }
  | ArchivePayloadRefusal;

export async function receiveArchiveMessage(
  input: ReceiveArchiveMessageInput,
  deps: ReceiveArchiveMessageDeps,
): Promise<ReceiveArchiveMessageResult> {
  const parsed = parseArchivePayload(input.payload);
  if (!parsed.ok) return parsed;
  const message = parsed.message;
  // Whoever signed it, it is not the row's sender: no key, signer or roster can
  // change that, so nothing is looked up for it.
  // MUTATION: compared after the signer lookup — the row sits `unknown-signer` and
  //   asks for a stranger's roster on every pass.
  if (message.context.senderUserId !== input.rowSenderUserId) {
    return { ok: false, reason: "sender-mismatch", signedUserId: message.context.senderUserId };
  }
  const keyIdB64 = toBase64(message.context.keyId);

  const row = await deps.keys.find(input.conversationId, keyIdB64);
  if (!row) return { ok: false, reason: "awaiting-key", keyId: message.context.keyId };

  const signer = await deps.signerPublicKey(message.context.senderUserId);
  if (!signer) {
    return {
      ok: false,
      reason: "unknown-signer",
      senderUserId: message.context.senderUserId,
      senderDeviceId: message.context.senderDeviceId,
    };
  }

  const key: ArchiveKey = {
    groupId: input.conversationId,
    keyId: fromBase64(row.key_id),
    key: deps.openSealedKey(row.sealed_key),
  };

  const opened = openArchiveMessage({ key, message, signerPublicKey: signer });
  if (!opened.ok) return { ok: false, reason: "refused", detail: opened.reason };

  return {
    ok: true,
    plaintext: opened.plaintext,
    senderUserId: message.context.senderUserId,
    senderDeviceId: message.context.senderDeviceId,
    suite: message.context.suite,
  };
}
