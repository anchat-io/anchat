/**
 * EncryptionService — the render path's one reader of a stored message row.
 *
 * Every readable row is this device's own sealed copy, opened through
 * `DirectMessageCrypto.openOwn`. A row that is not sealed says why it cannot be
 * read yet, by a marker the read path acts on — or, for a row the v1 stack
 * wrote, that nothing opens it (the v1 readers are deleted).
 */

import { isSealedMessageContent } from "@/data/crypto/v2/secretStore";
import { isGroupV2Payload } from "@/data/crypto/v2/groupEnvelope";
import { isArchivePayload } from "@/data/crypto/v2/archiveEnvelope";

import type { DirectMessageCrypto } from "./DirectMessageCrypto";

/**
 * A v2 group row whose sender key has not arrived yet.
 *
 * A marker rather than prose the reader has to pattern-match: the read path
 * distinguishes "waiting, it will resolve itself" from "this will never open",
 * and deciding that by regex over an error message is how the two get confused.
 */
export const SENDER_KEY_AWAITING = "GROUP_SENDER_KEY_AWAITING";

/**
 * An archive row whose key this device has not been handed yet.
 *
 * ITS OWN MARKER, NOT A SHADE OF THE ONE ABOVE. Both mean "waiting", and there
 * the resemblance ends: a sender key is being pushed to this device and will
 * arrive on its own, while an archive key has to be ASKED for by publishing a
 * want. Sharing a marker would mean sharing a remedy, and one of the two would
 * silently never run — a member scrolling into history would sit behind a
 * spinner while the app waited for a push nobody was going to send.
 */
export const ARCHIVE_KEY_AWAITING = "ARCHIVE_KEY_AWAITING";

type ConversationType = "DIRECT" | "GROUP" | "CHANNEL";

interface MessageEncryptionContext {
  conversationId: string;
  conversationType: ConversationType;
  /** Author of the message — always known. */
  senderUserId: string;
  /**
   * For DIRECT: the locally-logged-in user (the one reading or writing).
   *
   * - On encrypt: who the self-wrap is built for. Usually equals senderUserId.
   * - On decrypt: whose wraps map entry to look up. Distinct from senderUserId
   *   when the viewer IS the sender reading back their own outgoing message.
   *
   * Required for DIRECT; ignored for GROUP/CHANNEL.
   */
  viewerUserId?: string;
  /** For DIRECT encrypt: the OTHER participant's user_id. */
  recipientUserId?: string;
}

export interface IEncryptionService {
  encryptMessage(plaintext: string, ctx: MessageEncryptionContext): Promise<string>;
  decryptMessage(ciphertext: string, ctx: MessageEncryptionContext): Promise<string>;
}

/**
 * Production implementation. Stateless — delegates to existing static modules.
 *
 * The lazy-decrypt cache lives in the UI layer (a separate LRU around this
 * service); this module is pure compute.
 */
export class EncryptionService implements IEncryptionService {
  /**
   * The v2 reader. Optional only so a group-only context can construct this
   * without the Keychain; a DIRECT row that arrives without it throws rather
   * than being handed to the v1 reader, which would report "no wrap addressed
   * to you" for a message that is perfectly readable.
   */
  constructor(private readonly directCrypto?: DirectMessageCrypto) {}

  async encryptMessage(_plaintext: string, _ctx: MessageEncryptionContext): Promise<string> {
    // NOTHING ENCRYPTS THROUGH HERE ANY MORE, group or direct.
    //
    // A v2 send produces one envelope per recipient DEVICE and advances that
    // many ratchets, or seals under a sender key bound to a verified membership
    // head — neither of which fits behind "(plaintext, ctx) => string". A
    // caller that silently got something else back would ship a message the
    // recipient cannot read, with no error anywhere. `sendTextMessage` routes
    // DIRECT to `DirectMessageCrypto` and GROUP/CHANNEL to `GroupMessageCrypto`.
    throw new Error(
      "[EncryptionService] encryption goes through DirectMessageCrypto / GroupMessageCrypto (v2); " +
        "this path cannot produce a readable message",
    );
  }

  async decryptMessage(ciphertext: string, ctx: MessageEncryptionContext): Promise<string> {
    // THE ROW DECIDES, BEFORE THE CONVERSATION TYPE DOES.
    //
    // A v2 row — direct or group — is this device's own sealed copy, and it
    // reads the same either way. Checking the conversation type first would
    // send every sealed GROUP row to the v1 group reader, which would report a
    // missing group key for a message sitting right there, already decrypted
    // and resealed at apply time.
    if (isSealedMessageContent(ciphertext)) {
      if (!this.directCrypto) {
        throw new Error(
          "[EncryptionService] a v2 message needs DirectMessageCrypto; none was wired",
        );
      }
      return (await this.directCrypto.openOwn(ciphertext)).text;
    }
    if (isArchivePayload(ciphertext)) {
      // An archive row that is NOT sealed was never opened: this device does
      // not hold the key it names. Same shape as the group case below and the
      // same reason for being here — it must never reach the v1 reader, which
      // would go to the network for a key that does not exist for this row.
      //
      // The difference is what it means. A group row awaits a key that is being
      // pushed to it; this one awaits a key that has to be ASKED for, and the
      // ask is a want carrying the id the row names. So the marker is its own,
      // and the reconcile that drains it looks somewhere else entirely.
      throw new Error(ARCHIVE_KEY_AWAITING);
    }
    if (isGroupV2Payload(ciphertext)) {
      // A v2 group row that is NOT sealed was never opened: its sender key has
      // not arrived. It is not a v1 group message and must never reach
      // the v1 reader.
      //
      // It did, and the cost was paid on every render: the v1 manager went to
      // the NETWORK for a key that does not exist for this row — once per row,
      // per read — which is the "No local key record … server pull completed"
      // line repeating down the log and the hundreds of milliseconds that came
      // with it. The row is waiting on the settled-batch reconcile, and waiting
      // costs nothing.
      throw new Error(SENDER_KEY_AWAITING);
    }
    // A ROW THAT REACHES HERE WAS WRITTEN BY THE v1 STACK, and nothing opens
    // those now: a group's shared key is gone, and a direct message was sealed
    // to the account key this build no longer derives. Every v2
    // shape was matched above — sealed, archive-awaiting, sender-key-awaiting —
    // so falling through means the row predates all of them. Said by name, so
    // it is never read as a broken message or a key still on its way.
    throw new Error(
      `[EncryptionService] this ${ctx.conversationType === "DIRECT" ? "direct" : "group"} message ` +
        "was written by the v1 stack and can no longer be opened",
    );
  }

  /** The link preview of a v2 row, which travels inside the one body. */
  async decryptLinkPreview(
    ciphertext: string,
    ctx: MessageEncryptionContext,
  ): Promise<Record<string, unknown> | null> {
    if (isSealedMessageContent(ciphertext)) {
      if (!this.directCrypto) return null;
      return (await this.directCrypto.openOwn(ciphertext)).linkPreview ?? null;
    }
    const json = await this.decryptMessage(ciphertext, ctx);
    return JSON.parse(json) as Record<string, unknown>;
  }
}
