/**
 * The attachments of a served message that the storage network has released, as the server states them on the message row.
 *
 * `attachment.freed` is an event, and the events log is a 7-day ring: a device
 * offline longer never sees it. The pages that catch a device up (the snapshot,
 * a history page, the owed queue) therefore carry the state itself, so a
 * message written from any of them leaves its attachment rows marked exactly as
 * the live event would have. A message with nothing released carries `[]`; a
 * server that predates the field sends none, and then nothing is applied.
 */
import { logger } from "@/infrastructure/logger";
import type { Tx } from "@/infrastructure/db";
import type { AttachmentRepository } from "@/data/repositories/AttachmentRepository";

export interface UnpinnedAttachment {
  attachment_id: string;
  /** The server's `unpinned_at`, ms. */
  unpinned_at: number;
}

/** Read `unpinned_attachments` off a served message row; a malformed entry is said, not guessed. */
export function unpinnedOf(message: Record<string, unknown>): UnpinnedAttachment[] {
  const raw = message.unpinned_attachments;
  if (!Array.isArray(raw)) return [];
  const read: UnpinnedAttachment[] = [];
  for (const entry of raw as Array<Record<string, unknown> | null>) {
    const id = entry?.attachment_id;
    const at = entry?.unpinned_at;
    if (typeof id === "string" && id !== "" && typeof at === "number" && Number.isFinite(at)) {
      read.push({ attachment_id: id, unpinned_at: at });
    } else {
      logger.warn("attachments.unpinned_entry_malformed", { messageId: message.message_id });
    }
  }
  return read;
}

/**
 * Mark them on the message's rows, after the rows are written. The same
 * repository write the live `attachment.freed` makes: only that message's
 * attachment, first time wins.
 */
export async function applyUnpinnedAttachments(
  repo: AttachmentRepository,
  messageId: string,
  unpinned: readonly UnpinnedAttachment[],
  tx: Tx,
): Promise<void> {
  for (const a of unpinned) {
    await repo.markUnpinnedOfMessage(a.attachment_id, messageId, a.unpinned_at, tx);
  }
}
