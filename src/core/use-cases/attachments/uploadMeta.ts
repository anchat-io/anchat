/**
 * The job that tells the server about an attachment that has been uploaded
 * (`attachment.upload-meta`): its stored file id and thumbnail's (migration
 * 0309), so it is counted in use, kept and released with the attachment.
 *
 * Built by the outbox's upload step in the transaction that learns the file
 * ids (`runQueuedUpload`), so the job never exists half-written. It
 * used to be enqueued by `registerAttachment` after a send whose upload had
 * already happened at the tap.
 *
 * THE SERVER KNOWS AN ATTACHMENT ONLY THROUGH ITS MESSAGE: the call is refused
 * ("parent message not found") if `message.create` has not landed. A message is
 * sealed when the outbox sends it, so its job can be backing off
 * while this one is due; the job is therefore the message's CHILD, and without
 * the link this would go first, be refused for good and leave the file
 * unregistered.
 */

import type { OutboxOpInput } from "@/infrastructure/sync/types";
import type { AttachmentType } from "@/data/repositories/AttachmentRepository";
import { storedFileIdOf } from "@/shared/storedFile";

/** The outbox op of an attachment's registration. */
const UPLOAD_META_OP = "attachment.upload-meta";

interface UploadMetaInput {
  attachmentId: string;
  messageId: string;
  conversationId: string;
  attachmentType: AttachmentType;
  /** The stored file's id. */
  fileId: string;
  /** The thumbnail's stored file id, when there is one. */
  thumbnailFileId?: string | null;
  mimeType?: string | null;
  /** The stored object's size, padded: the reservation's, never the plaintext's. */
  sealedBytes: number;
  /** The message's `message.create` job, which this one waits for. */
  parentOutboxId: string;
}

export function uploadMetaOp(input: UploadMetaInput): OutboxOpInput {
  return {
    op: UPLOAD_META_OP,
    idempotency_key: input.attachmentId,
    conversation_id: input.conversationId,
    parent_outbox_id: input.parentOutboxId,
    payload: {
      attachment_id: input.attachmentId,
      attachment_type: input.attachmentType,
      message_id: input.messageId,
      conversation_id: input.conversationId,
      file_id: storedFileIdOf(input.fileId, input.attachmentId),
      thumbnail_file_id: input.thumbnailFileId
        ? storedFileIdOf(input.thumbnailFileId, input.attachmentId)
        : undefined,
      mime_type: input.mimeType ?? undefined,
      sealed_bytes: input.sealedBytes,
      // No file name: it rides inside the sealed body.
    },
  };
}
