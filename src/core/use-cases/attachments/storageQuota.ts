/**
 * The storage quota, checked at the tap from what this device already holds.
 *
 * The tap does no network, so the check cannot ask the server. It does not need
 * to: the tier of the account's OWN user is read from the local database
 * (`SubscriptionService.resolveTier` goes to the server only for ANOTHER user's
 * tier), and what is used is summed from this device's own attachment rows —
 * those already stored AND those still waiting to be uploaded, so two sends
 * made offline cannot each pass against the same used amount. A row whose
 * upload was refused for good (FAILED) is not counted: it was never stored.
 *
 * It is the early line, not the real one. The server's `TIER_GATE` is the
 * authority (`attachment-upload-meta` mirrors `canUploadAttachment` against the
 * storage it holds), and a refusal from there is final.
 */

import type { LocalDb } from "@/infrastructure/db";
import { canUploadAttachment, getStorageQuotaBytes } from "@/features/subscription/gates";
import type { Tier } from "@/features/subscription/types";

/**
 * Thrown when an upload would exceed the user's storage quota. EXPECTED,
 * user-facing condition — the caller says so on screen and must NOT log it as an
 * error (it's not a bug).
 */
export class StorageQuotaExceededError extends Error {
  constructor(public readonly limitMb: number) {
    super(
      `You've used your ${limitMb} MB storage quota. Upgrade to Premium to send more attachments.`,
    );
    this.name = "StorageQuotaExceededError";
  }
}

interface StorageQuotaDeps {
  /**
   * The read connection, not the write lane: this is the first thing a tap waits on, and a
   * fresh read queues behind every write turn ahead of it (sync pages, the outbox), so nothing
   * was compressed, sealed or drawn until that queue drained. A sum a moment behind the last
   * commit decides the same: it is the early line, the server's gate is the real one.
   */
  db: Pick<LocalDb, "getAll">;
  /** The tier of this account, from local data (never the server). */
  tierOf: (userId: string) => Promise<Tier>;
}

/**
 * Throw `StorageQuotaExceededError` when `userId`'s attachments plus
 * `pendingBytes` would pass their tier's cap. `pendingBytes` is the total size
 * of what is about to be sent; 0 still catches the already-at-limit case.
 */
export async function assertWithinStorageQuota(
  userId: string,
  pendingBytes: number,
  deps: StorageQuotaDeps,
): Promise<void> {
  const tier = await deps.tierOf(userId);
  const limit = getStorageQuotaBytes(tier);
  if (limit === null) return;
  const rows = await deps.db.getAll<{ total: number | null }>(
    // The canonical LOCAL table is message_attachments (file_size); the bare
    // `attachments` table is never populated locally. What the network released
    // (`unpinned_at`) no longer counts, as on the server (quota = pinned bytes):
    // the row is kept for the device's sake, not for the quota's.
    `SELECT COALESCE(SUM(a.file_size), 0) AS total
     FROM message_attachments a
     INNER JOIN messages m ON m.message_id = a.message_id
     WHERE m.sender_id = ? AND a.client_upload_status <> 'FAILED' AND a.unpinned_at IS NULL`,
    [userId],
  );
  const used = Number(rows[0]?.total || 0);
  if (!canUploadAttachment(tier, used, pendingBytes)) {
    throw new StorageQuotaExceededError(Math.round(limit / (1024 * 1024)));
  }
}
