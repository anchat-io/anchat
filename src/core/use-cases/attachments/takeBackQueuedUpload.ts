/**
 * Take a message back whose upload has not finished.
 *
 * Its send is the job's child and waits for it, so the message has not left this
 * phone. What the take-back costs is the job's state, by the one rule for a file
 * message that ends unsent (`releaseUnsentFilesOf`):
 *  - never run: the job and everything hanging off it go now; nothing was claimed,
 *    and the caller removes the sealed files once the transaction has committed;
 *  - run, not settled (waiting after a try, in flight, parked): it may have created
 *    stored files and claimed them, and a claim of it may be in the air. It is told to
 *    end itself: its own next run deletes every stored file it created (its `sessions`), releases exactly what it logged, removes its sealed files
 *    and itself. A running upload is not aborted mid-part; it stops before its next part
 *    (`beforeEach` asks the job's state);
 *  - refused for good: the stored files it created were deleted before the refusal was
 *    reported (`runQueuedUpload`), its claims released with the refusal (and anything
 *    left in its log is now); the job and its tree go, and the caller removes the files.
 *
 * Nothing else deletes a stored file whose message never left: it is created with
 * `retain_seconds: 0`, kept until deleted, and no server prune walks files nobody
 * claimed or registered. So the job that created it deletes it, by name in its log,
 * and a delete that fails keeps the job and is tried again.
 */

import type { Tx } from "@/infrastructure/db";
import { QUEUED_UPLOAD_OP } from "./queuedUploadJob";
import { releaseUnsentFilesOf, type UnsentFilesOutbox } from "./attachmentClaim";

/**
 * Decided in the caller's transaction, against the job as it is NOW (a start is
 * its own transaction, so it cannot slip in between). Returns the attachment ids
 * whose sealed files the caller removes after the commit (none when the job ends
 * itself), or null when there is no unfinished upload to take back (the caller
 * then tries the message's send).
 */
export async function takeBackQueuedUpload(
  messageId: string,
  tx: Tx,
  outbox: UnsentFilesOutbox,
): Promise<string[] | null> {
  const job = await outbox.findByOpAndKeyIn(QUEUED_UPLOAD_OP, messageId, tx);
  if (!job || job.status === "SYNCED") return null;
  const outcome = await releaseUnsentFilesOf({ messageId }, tx, outbox);
  switch (outcome.job) {
    case "removed":
      return outcome.sealedFiles;
    case "cancelled":
      return [];
    case "released": {
      // Refused for good: dead, with whatever still hangs off it.
      const rows = await tx.getAll<{ attachment_id: string }>(
        `SELECT attachment_id FROM message_attachments WHERE message_id = ?`,
        [messageId],
      );
      await outbox.discardTree(job.outbox_id, tx);
      return rows.map(r => r.attachment_id);
    }
    case "none":
      throw new Error(
        `takeBackQueuedUpload: the upload job of ${messageId} is gone mid-transaction`,
      );
  }
}
