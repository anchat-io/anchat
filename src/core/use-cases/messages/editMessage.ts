/**
 * editMessage — own message TEXT edit within 24h.
 *
 * WRITTEN AT THE TAP, SEALED WHEN THE OUTBOX SENDS IT, as a send
 * is (`queuedSend.ts`). An edit is a fresh ciphertext for every
 * recipient device, and sealing it needs the network (their roster, their
 * prekeys, a group's chain): it used to run here, so offline, or on a socket
 * the gateway closed, the edit failed where it was typed. The tap now commits,
 * in ONE local transaction, the row showing the new text sealed for this device
 * (`editLocal`: the edit PENDING, the version the server holds kept beside it)
 * and the `message.edit` job carrying a seal request; the flusher seals it for
 * the recipients when it sends it, ratchet state and ciphertext in one
 * transaction, so a retry resends the same bytes.
 *
 * The job is ordered behind a still-unsent create of the message (its parent
 * link) and behind an older edit of the same message (its order key,
 * outboxOrder.ts): every edit is sent, in the order made, and the server keeps
 * the last. A newer edit shows over an older one at once.
 */

import { mintVersionId } from "@/data/crypto/v2/boundPlaintext";
import { requireSendableBody } from "@/data/crypto/v2/messageBody";
import type { LocalDb } from "@/infrastructure/db";
import type { MessageRepository } from "@/data/repositories/MessageRepository";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { DomainError, ROOM_READ_ONLY } from "./sendMessage";
import { roomPostingIn } from "@/data/repositories/ParticipantRoomRepositories";
import { mayPostInRoom } from "@/shared/roomPosting";
import type { DirectMessageCrypto } from "@/infrastructure/crypto/DirectMessageCrypto";
import type { GroupMessageCrypto } from "@/infrastructure/crypto/GroupMessageCrypto";
import { DIRECT_V2_ENCRYPTION_VERSION } from "@/data/crypto/v2/directEnvelope";
import { editIdempotencyKey } from "@/shared/editState";
import { logger } from "@/infrastructure/logger";
import {
  QUEUED_EDIT_OP,
  holdTapSeal,
  pendingCreateJobOf,
  queuedEditPayload,
  readQueuedEdit,
  sealQueuedSendAtTap,
  type QueuedSend,
} from "./queuedSend";
import { DM_EDIT_OP, dmEditPayload } from "@/core/use-cases/dm/editDm";
import { GRP_EDIT_OP, grpEditPayload } from "@/core/use-cases/groups/grpPlanners";
import { isPrivateGroupIn } from "@/core/use-cases/groups/privateGroup";
import { canEditMessage } from "@/shared/messageHelpers";
import { releaseTapCapsulesWhen } from "@/shared/sendCapsules";

interface EditMessageInput {
  messageId: string;
  newText: string;
  userId: string;
  conversationType: "DIRECT" | "GROUP" | "CHANNEL";
  recipientUserId?: string;
}

interface EditMessageDeps {
  db: LocalDb;
  messageRepo: MessageRepository;
  outbox: OutboxRepository;
  /** Seals the new text for this device (the row's copy, and what the seal opens). */
  directCrypto?: Pick<DirectMessageCrypto, "sealForSelf"> & Partial<DirectMessageCrypto>;
  /**
   * Required for GROUP/CHANNEL — which reader the edit is stamped for. Whole, a public group's
   * edit is sealed at its tap (`sealQueuedSendAtTap`).
   */
  groupCrypto?: Pick<GroupMessageCrypto, "sendVersionFor"> & Partial<GroupMessageCrypto>;
  now?: () => Date;
}

export async function editMessage(
  input: EditMessageInput,
  deps: EditMessageDeps,
): Promise<{ editedAt: string; versionId: string }> {
  const msg = await deps.messageRepo.findById(input.messageId);
  if (!msg) throw new DomainError("NOT_FOUND");

  const nowDate = deps.now?.() ?? new Date();
  if (!canEditMessage(msg, input.userId, nowDate)) {
    throw new DomainError("NOT_ALLOWED", "edit window expired or message not editable");
  }

  if (!input.newText.trim()) throw new DomainError("EMPTY_MESSAGE");
  // An edit's body is its text: held to the same maximum as a send.
  requireSendableBody({ text: input.newText });

  const editedAt = nowDate.toISOString();
  // The new version's identity, random and apart from `editedAt`: two
  // edits in one millisecond, or after the clock moved back, are still two
  // versions. It is also the server's `edit_nonce`.
  const versionId = mintVersionId();
  const isDirect = input.conversationType === "DIRECT";
  // An edit of a message still waiting to be sent must not reach anyone before
  // it: linked to that job, read before the transaction below (see
  // `pendingCreateJobOf`), whichever plane queued it.
  const createJob = await pendingCreateJobOf(deps.outbox, input.messageId);

  // NOTHING HERE TOUCHES THE NETWORK: what the tap needs is local,
  // the text sealed under this device's own key and which reader the version
  // is stamped for — the same as a send's tap.
  if (!deps.directCrypto) {
    throw new DomainError("DIRECT_CRYPTO_UNAVAILABLE", "v2 direct crypto is not wired");
  }
  let encryptionVersion: number;
  if (isDirect) {
    if (!input.recipientUserId) {
      throw new DomainError("RECIPIENT_REQUIRED", "a direct message needs its recipient");
    }
    encryptionVersion = DIRECT_V2_ENCRYPTION_VERSION;
  } else {
    if (!deps.groupCrypto) {
      throw new DomainError("GROUP_CRYPTO_UNAVAILABLE", "v2 group crypto is not wired");
    }
    // From the layer that knows the group's model, as for a send: an edit in a
    // public group is an archive message, and the version names that reader.
    // The seal checks the version it makes against this one.
    encryptionVersion = await deps.groupCrypto.sendVersionFor(msg.conversation_id);
  }
  // Kept in memory for the edit on its way, as a send's copy is (`sendCapsules.ts`).
  const selfSealed = await deps.directCrypto.sealForSelf(input.newText, undefined, undefined, {
    tap: true,
  });

  // No session or chain is stepped here: nothing to race for, nothing to retry
  // (the seal has both: the deposit scheduler's for a DM, `sealQueuedSend` for
  // a group).
  // A public group's edit row the tap seals itself once it has committed.
  let sealAtTap = null as {
    outboxId: string;
    queued: QueuedSend;
    settle: (seal: Promise<unknown> | null) => void;
  } | null;
  const written = deps.db.runInTransaction(async tx => {
    // An edit is new text: in a read-only room it is the group's owner's and
    // admins' alone, as a send is (the server refuses it, `ROOM_READ_ONLY`).
    // Nothing is written. Read in the transaction, as this device holds the
    // room and the role now.
    const posting = await roomPostingIn(tx, msg.conversation_id, input.userId);
    if (!mayPostInRoom(posting.room, posting.groupRole)) {
      throw new DomainError(
        ROOM_READ_ONLY,
        "this room is read only: its group's owner and admins post",
      );
    }
    await deps.messageRepo.editLocal(input.messageId, selfSealed, editedAt, versionId, tx);
    if (isDirect) {
      // A DM's edit is deposits: ONE `dm.edit` row, placed on the
      // author's clock and sealed per recipient device by the scheduler.
      await deps.outbox.enqueue(tx, {
        op: DM_EDIT_OP,
        idempotency_key: editIdempotencyKey(input.messageId, versionId),
        conversation_id: msg.conversation_id,
        parent_outbox_id: createJob,
        payload: dmEditPayload({
          message_id: input.messageId,
          conversation_id: msg.conversation_id,
          peer_user_id: input.recipientUserId as string,
          sender_id: input.userId,
          version_id: versionId,
          edited_at: editedAt,
          self_sealed: selfSealed,
        }),
      });
      return;
    }
    // A private group's edit is a `grp.edit` deposit, never `message.edit`.
    if (await isPrivateGroupIn(tx, msg.conversation_id)) {
      await deps.outbox.enqueue(tx, {
        op: GRP_EDIT_OP,
        idempotency_key: editIdempotencyKey(input.messageId, versionId),
        conversation_id: msg.conversation_id,
        parent_outbox_id: createJob,
        payload: grpEditPayload({
          message_id: input.messageId,
          conversation_id: msg.conversation_id,
          sender_id: input.userId,
          version_id: versionId,
          edited_at: editedAt,
          self_sealed: selfSealed,
        }),
      });
      return;
    }
    const editPayload = queuedEditPayload(
      {
        message_id: input.messageId,
        conversation_id: msg.conversation_id,
        edit_nonce: versionId,
        encryption_version: encryptionVersion,
        edited_at: editedAt,
      },
      {
        kind: "group",
        user_id: input.userId,
        recipient_user_id: null,
        version_id: versionId,
        // The time the body binds: an edit's is its own.
        sent_at: editedAt,
        self_sealed: selfSealed,
      },
    );
    const queuedRow = await deps.outbox.enqueue(tx, {
      op: QUEUED_EDIT_OP,
      idempotency_key: editIdempotencyKey(input.messageId, versionId),
      conversation_id: msg.conversation_id,
      parent_outbox_id: createJob,
      // Server contract (serverless/message-edit/function.go): message_id,
      // conversation_id, edit_nonce, encrypted_content (made by the seal),
      // encryption_version, edited_at. `edit_nonce` is the version id: the
      // server's idempotency key and the `version_id` it stores, so a retry of
      // this edit dedupes and another edit never does.
      payload: editPayload,
    });
    // Its first seal is the tap's own, below, when nothing waits ahead of it: an edit of a
    // message still unsent is sealed after it, by the outbox.
    if (createJob === undefined) {
      sealAtTap = {
        outboxId: queuedRow.outbox_id,
        queued: readQueuedEdit(editPayload)!,
        settle: holdTapSeal(queuedRow.outbox_id),
      };
    }
  });
  try {
    await releaseTapCapsulesWhen(written, [selfSealed]);
  } catch (err) {
    sealAtTap?.settle(null);
    throw err;
  }
  const direct = deps.directCrypto;
  const group = deps.groupCrypto;
  // Sealed before the tap resolves, while the history is open (`sealQueuedSendAtTap`).
  if (sealAtTap && direct?.openOwn && group?.encrypt && group.openAccountSigningKey) {
    const { outboxId, queued, settle } = sealAtTap;
    // Only a row the outbox would take now: never sealed ahead of one it is held behind.
    // MUTATION: sealed whatever the selector holds — a message seals under a key not landed.
    const selectable = await deps.outbox.selectableNow(outboxId).catch(() => false);
    const sealing = !selectable
      ? Promise.resolve()
      : sealQueuedSendAtTap(
          { outboxId, queued },
          {
            db: deps.db,
            outbox: deps.outbox,
            messageRepo: deps.messageRepo,
            directCrypto: direct as DirectMessageCrypto,
            groupCrypto: group as GroupMessageCrypto,
          },
        );
    settle(sealing);
    await sealing;
  } else {
    sealAtTap?.settle(null);
  }
  logger.info("editMessage.queued", {
    messageId: input.messageId,
    direct: isDirect,
    waitsOnCreate: createJob !== undefined,
  });

  // Returned so the hook can warm the decrypt cache under the new version's
  // key (see useMessages.decryptCacheKey).
  return { editedAt, versionId };
}
