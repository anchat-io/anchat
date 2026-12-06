/**
 * A DM's file the storage network no longer holds: the download
 * answered 404, and not the 404 of a file still on its way (`isStorageNotFound`). A DM has no server conversation, so no `attachment.freed`
 * event reaches it — the file is its uploader's claim alone, unpinned at its
 * tier's expiry or by a release on delete-for-everyone. The 404 is the one fact
 * this device gets, and it is kept as the same fact the event writes for a
 * group's file: `message_attachments.unpinned_at`, so the bubble says
 * "No longer stored" instead of failing the same download on every render, and
 * a local copy is shown and never evicted.
 */

import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import type { AttachmentRepository } from "@/data/repositories/AttachmentRepository";

// Not every 404 is a release: one that says the content was pinned moments ago
// and is not yet visible is a wait. The one rule lives beside
// the media failure kinds, which ask the same question.
export { isStorageNotFound } from "@/shared/storageAvailability";

export interface DirectFileReleasedDeps {
  db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> };
  attachmentRepo: Pick<AttachmentRepository, "markDirectFileReleased">;
  now: () => number;
}

/** Mark every DM row of the stored file `fileId` released, in one transaction; the messages marked. */
export async function markDirectFileReleased(
  fileId: string,
  deps: DirectFileReleasedDeps,
): Promise<string[]> {
  const marked = await deps.db.runInTransaction(tx =>
    deps.attachmentRepo.markDirectFileReleased(fileId, deps.now(), tx),
  );
  logger.info("attachment.download_not_found", {
    fileId,
    // Zero is a fact here: a group's file (released by its event) or a row
    // already marked; the count is what this answer changed.
    markedMessages: marked.length,
  });
  return marked;
}
