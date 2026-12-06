/**
 * Attachment use cases.
 *
 * Sealing and uploading an attachment is `queuedUpload`: the tap
 * seals the file on this phone and the outbox uploads it. What is left here is
 * the rest of an attachment's life: marking it fetched and freeing storage.
 *
 */

import type { LocalDb } from "@/infrastructure/db";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { generateUUID } from "@/shared/uuid";

/** The outbox op of "Free up space"; the Storage card asks the outbox whether one is still on its way. */
export const STORAGE_CLEAR_OP = "storage.clear-attachments";

interface ClearAllAttachmentsDeps {
  db: LocalDb;
  outbox: OutboxRepository;
  /**
   * When set, only the user's OWN uploaded attachments are marked released
   * locally (mirrors the server op, which is always caller-scoped) — used by the
   * "Free up space" action on the network-storage card. Omit to wipe the entire
   * local catalog, including received media (used by Delete All Data, which
   * nukes everything anyway).
   */
  userId?: string;
}

/**
 * Free storage — NETWORK, and the bookkeeping of it on this device.
 *
 * - Local, with `userId` ("Free up space"): the user's OWN uploaded
 *   attachments are marked released (`unpinned_at`) and KEPT, exactly
 *   as the server marks them and as a retention release does. The row is what
 *   tells this device that the network let go: the sender's original, still on
 *   this phone, is then the only copy — drawn in its bubble and protected from
 *   the cache cleanup (`soleCopyGuard`). Deleting the row made "the network let
 *   go" and "this device never had it" the same bytes. Only a row that was
 *   stored on the network is marked: one still waiting to upload (or refused for
 *   good) was never there to release, and the server frees only what was pinned
 *   by the request's time. A row already released keeps its first time.
 * - Local, without `userId` ("Delete All Data"): removes every `message_attachments`
 *   row of the local catalog, received media included — the whole account's
 *   data goes anyway (the cached FILES are freed separately via persistentCache).
 * - Network: enqueues `storage.clear-attachments`. The server marks the
 *   caller's pinned rows and answers; a background job then unpins their files
 *   and records each row released, a few at a time (storage calls take seconds
 *   each), so quota falls run by run and `storage.usage` says how many bytes
 *   are still being released (`releasing_bytes`). The server op is ALWAYS
 *   caller-scoped regardless of the local scope.
 *
 * Per-attempt idempotency key (UUID) so a re-tap is never a silent outbox no-op.
 *
 * NOTE: this does NOT emit `storage_changed`. The network-storage card reads
 * SERVER-authoritative usage (`storage.usage`), which only drops once the op
 * lands — so the refresh MUST fire on the op's SYNCED (OutboxFlusher), not here;
 * the releases that follow arrive as `attachment.freed` events, and the apply
 * handler announces `storage_changed` for the sender's own rows.
 * Emitting at enqueue time would trigger a refresh that reads the still-old
 * server value (the op hasn't run yet) and races the SYNCED refresh, leaving the
 * card stuck on the pre-clear number — the "Free up space did nothing" symptom.
 * The marked messages ARE announced (`messages_changed:<conversation>`): their
 * bubbles read the row.
 */
export async function clearAllAttachments(deps: ClearAllAttachmentsDeps): Promise<void> {
  await deps.db.runInTransaction(async tx => {
    if (deps.userId) {
      const marked = await tx.getAll<{ message_id: string; conversation_id: string }>(
        `SELECT DISTINCT a.message_id, m.conversation_id
           FROM message_attachments a
           INNER JOIN messages m ON m.message_id = a.message_id
          WHERE m.sender_id = ? AND a.unpinned_at IS NULL
            AND a.client_upload_status IN ('UPLOADED', 'DOWNLOADED')`,
        [deps.userId],
      );
      await tx.execute(
        `UPDATE message_attachments SET unpinned_at = ?
           WHERE unpinned_at IS NULL
             AND client_upload_status IN ('UPLOADED', 'DOWNLOADED')
             AND message_id IN (
               SELECT message_id FROM messages WHERE sender_id = ?
             )`,
        [Date.now(), deps.userId],
      );
      for (const row of marked) {
        tx.emit(`messages_changed:${row.conversation_id}`, { messageId: row.message_id });
      }
    } else {
      await tx.execute(`DELETE FROM message_attachments`);
    }
    await deps.outbox.enqueue(tx, {
      op: STORAGE_CLEAR_OP,
      idempotency_key: `storage-clear:${generateUUID()}`,
      // The server frees only what was pinned by this moment, so a retry of
      // this request never frees media sent after the tap.
      payload: { requested_at: new Date().toISOString() },
    });
  });
}
