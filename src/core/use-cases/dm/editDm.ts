/**
 * An edit of a direct message on the delivery plane: `dm.edit`.
 *
 * The tap: `editMessage` writes the new version sealed for
 * this device (`editLocal`, the edit PENDING with the version the peer holds
 * kept beside it) and queues ONE row, now `dm.edit`, ordered behind the
 * message's unsent `dm.send` (parent link) and behind an older edit of the
 * same message (`message-edit:<id>`).
 *
 * The plan places the edit on the author's clock: its position is the
 * version's (`server_seq` on every device that applies it, so the newest edit
 * wins wherever it lands first), and it rides in the body. The event carries
 * the row's descriptors again (`MessageBody.meta`): a receiver writes the
 * version whole, and an edit that carried none would clear them.
 */

import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { encodeDmMessage } from "@/data/crypto/v2/dmEvent";
import type { DmRowPlanner } from "@/infrastructure/delivery/interfaces";
import { logger } from "@/infrastructure/logger";
import { depositsRefusedReason } from "@/shared/sendFailure";
import {
  DM_DEPOSITS_REFUSED,
  DmRowMootError,
  DmRowUnreadableError,
  dmPayloadOf,
  freshDmPayloadOf,
  positionOfRow,
  str,
  type DmPlannerDeps,
} from "./sendDm";

export const DM_EDIT_OP = "dm.edit";

export interface DmEditPayload {
  message_id: string;
  conversation_id: string;
  peer_user_id: string;
  sender_id: string;
  /** The edit's version id: what the body binds, and what settles the edit. */
  version_id: string;
  /** The edit's own time: what the body binds as its `sent_at`. */
  edited_at: string;
  /** The new text sealed under this device's own key. */
  self_sealed: string;
}

export function dmEditPayload(p: DmEditPayload): Record<string, unknown> {
  return { ...p };
}

export function dmEditPlanner(deps: DmPlannerDeps): DmRowPlanner {
  return {
    async plan(row, tx) {
      const p = dmPayloadOf(row);
      const messageId = str(row.op, p, "message_id");
      const conversationId = str(row.op, p, "conversation_id");
      const peer = str(row.op, p, "peer_user_id");
      const versionId = str(row.op, p, "version_id");
      const editedAt = str(row.op, p, "edited_at");

      const msg = await tx.get<{
        deleted_at: string | null;
        content_type: string;
        reply_to_message_id: string | null;
        metadata: string | null;
      }>(
        `SELECT deleted_at, content_type, reply_to_message_id, metadata
           FROM messages WHERE message_id = ? AND conversation_id = ?`,
        [messageId, conversationId],
      );
      if (!msg) throw new DmRowMootError(messageId, "message-gone");
      // An edit of a message deleted since is not sent: the delete is what the
      // peer is owed, and it travels on its own row.
      if (msg.deleted_at !== null) throw new DmRowMootError(messageId, "message-deleted");

      const position = await positionOfRow(row, p, "position", conversationId, tx, deps);
      const own = await deps.directCrypto.openOwn(str(row.op, p, "self_sealed"));
      const bytes = encodeDmMessage(
        {
          suite: CURRENT_SUITE.id,
          senderUserId: str(row.op, p, "sender_id"),
          conversationId,
          messageId,
          versionId,
          purpose: "edit",
          sentAtMs: Date.parse(editedAt),
          addressed: [],
          rosterVersions: [],
        },
        {
          text: own.text,
          ...(own.linkPreview ? { linkPreview: own.linkPreview } : {}),
          ...(own.attachmentKeys ? { attachmentKeys: own.attachmentKeys } : {}),
          position,
          meta: {
            contentType: msg.content_type,
            replyToMessageId: msg.reply_to_message_id,
            metadata: msg.metadata,
          },
        },
      );
      return {
        event: {
          type: "message.edited",
          eventId: `${messageId}:${versionId}`,
          conversationId,
          body: bytes,
        },
        peers: [peer],
        ownCopy: true,
        position,
      };
    },

    async onPeerJobsSettled(row, outcome, tx, refusal) {
      const p = await freshDmPayloadOf(row, tx);
      const messageId = str(row.op, p, "message_id");
      const versionId = str(row.op, p, "version_id");
      if (outcome === "sent") {
        const position = p.position;
        if (typeof position !== "number") {
          throw new DmRowUnreadableError(
            row.op,
            `${messageId}: settled without the position its plan drew`,
          );
        }
        await deps.messageRepo.markEditSynced(
          messageId,
          versionId,
          position,
          str(row.op, p, "self_sealed"),
          str(row.op, p, "edited_at"),
          tx,
        );
      } else if (outcome === "refused") {
        const reason = depositsRefusedReason(refusal, DM_DEPOSITS_REFUSED);
        await deps.messageRepo.refuseEdit(messageId, versionId, reason, tx);
      } else {
        await deps.messageRepo.markEditParked(messageId, versionId, tx);
      }
      logger.info("dm.edit.settled", { messageId, outcome });
    },
  };
}
