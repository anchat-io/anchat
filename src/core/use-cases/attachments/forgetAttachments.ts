/**
 * forgetAttachments
 *
 * Centralized cleanup helpers used by every delete path (per-message,
 * bulk, per-conversation, vanish). Responsibilities:
 *
 * 1. Drop the device's `persistentCache` entry for each CID so the local
 *    file is removed and storage analytics stay accurate.
 * 2. Hard-delete the relevant `attachments` rows (where applicable).
 *
 * Server-side GC for unpinned blobs is handled by the `prune-attachments`
 * serverless cron job — the client doesn't need a dedicated unpin queue.
 *
 * Use cases:
 * - `forgetAttachmentsForMessages(ids)` — single or bulk message delete.
 *   Hard-deletes the `attachments` rows (caller is responsible for the
 *   message tombstone or DELETE).
 * - `forgetAttachmentsForConversation(id)` — bulk conversation cleanup.
 *   Does NOT hard-delete the rows because callers run
 *   `DELETE FROM messages WHERE conversation_id = ?` which cascades via
 *   the FK constraint. We only clear the local cache here.
 * - `forgetSingleAttachment(attachmentId)` — single attachment removal
 *   from a multi-attachment message.
 */

import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import persistentCache from "@/shared/persistentCache";

interface AttachmentRow {
  attachment_id: string;
  message_id: string;
  encrypted_file_url: string;
  thumbnail_url: string | null;
  conversation_id?: string;
}

async function clearCache(cid: string): Promise<void> {
  if (!cid) return;
  try {
    await persistentCache.delete(cid);
  } catch (err) {
    console.warn("[forgetAttachments] persistentCache.delete failed:", err);
  }
}

async function processRow(row: AttachmentRow): Promise<void> {
  await clearCache(row.encrypted_file_url);
  if (row.thumbnail_url) {
    await clearCache(row.thumbnail_url);
  }
}

/**
 * Forget attachments tied to one or more messages. Caller still runs
 * its own `UPDATE messages SET deleted_at` (or `DELETE FROM messages`)
 * — this helper only deals with the attachment side.
 */
export async function forgetAttachmentsForMessages(messageIds: string[]): Promise<void> {
  if (messageIds.length === 0) return;

  const infra = getLocalFirstInfra();
  const placeholders = messageIds.map(() => "?").join(",");

  const rows = await infra.db.getAll<AttachmentRow>(
    `SELECT a.attachment_id, a.message_id, a.encrypted_file_url, a.thumbnail_url,
            m.conversation_id
       FROM message_attachments a
       INNER JOIN messages m ON m.message_id = a.message_id
      WHERE a.message_id IN (${placeholders})`,
    messageIds,
  );

  if (rows.length === 0) {
    console.log(`[forgetAttachments] No attachments for ${messageIds.length} message(s)`);
    return;
  }

  for (const row of rows) {
    await processRow(row);
  }

  // Hard delete attachment rows — caller will tombstone the messages separately.
  await infra.db.execute(
    `DELETE FROM message_attachments WHERE message_id IN (${placeholders})`,
    messageIds,
  );

  console.log(
    `[forgetAttachments] Forgot ${rows.length} attachment(s) across ${messageIds.length} message(s)`,
  );
}

/**
 * Forget every attachment whose parent message lives in this conversation.
 * Does NOT hard-delete the rows — the caller's
 * `DELETE FROM messages WHERE conversation_id = ?` will cascade via FK.
 * We only collect CIDs (for the unpin queue) and clear local cache.
 */
export async function forgetAttachmentsForConversation(conversationId: string): Promise<void> {
  const infra = getLocalFirstInfra();

  const rows = await infra.db.getAll<AttachmentRow>(
    `SELECT a.attachment_id, a.message_id, a.encrypted_file_url, a.thumbnail_url
       FROM message_attachments a
       INNER JOIN messages m ON m.message_id = a.message_id
      WHERE m.conversation_id = ?`,
    [conversationId],
  );

  if (rows.length === 0) {
    console.log(
      `[forgetAttachments] No attachments in conversation ${conversationId.slice(0, 8)}...`,
    );
    return;
  }

  for (const row of rows) {
    await processRow(row);
  }

  console.log(
    `[forgetAttachments] Forgot ${rows.length} attachment(s) in conversation ${conversationId.slice(0, 8)}...`,
  );
}
