/**
 * The persist step of an optimistic send, and what it owes when it fails.
 *
 * `useMessages.sendMessage` paints a placeholder at once and then writes the
 * message locally. A write that fails (a conversation erased from this device,
 * a full disk) used to be swallowed after the placeholder was marked FAILED, and
 * the caller was handed a message anyway — so the attachments hook went on to
 * spend the picked copies of a message that never persisted. The outcome is now
 * a fact the caller can read: written, or not.
 */

import { logger } from "@/infrastructure/logger";

interface PersistOptimisticSendArgs {
  /** The local write: conversation lookup, link preview, `sendTextMessage`. */
  write: () => Promise<unknown>;
  /** The placeholder goes red: no row exists, so it is the only representation. */
  markFailed: () => void;
  /** The attachments this send sealed; no row will ever name their files. */
  attachments: ReadonlyArray<{ attachment_id?: unknown; local_uri?: unknown }>;
  /** The account that sealed them. */
  accountId: string;
  /** Removes sealed files and the sender's own copies (`discardUnsentAttachments`). */
  discardUnsent: (
    attachments: Array<{ attachment_id: string; local_uri?: string | null }>,
    accountId: string,
  ) => Promise<void>;
}

/**
 * Resolves true when the message was written, false when it was not — after the
 * placeholder is marked FAILED and what the send sealed is removed. Never throws:
 * the failure is the return value, and is said.
 */
export async function persistOptimisticSend(args: PersistOptimisticSendArgs): Promise<boolean> {
  try {
    await args.write();
    return true;
  } catch (err) {
    // Only a LOCAL failure lands here: the tap writes the message and
    // its outbox jobs and touches no network, so a dropped socket cannot. What
    // the recipient's devices answer comes later, from the outbox, on the
    // persisted row (`client_failed_reason`), never on this placeholder.
    logger.error("useMessages.send_failed", err);
    args.markFailed();
    const sealed = args.attachments.filter(
      (a): a is { attachment_id: string; local_uri?: string | null } =>
        typeof a.attachment_id === "string",
    );
    if (sealed.length > 0) {
      try {
        await args.discardUnsent(sealed, args.accountId);
      } catch (cleanupErr) {
        logger.error("useMessages.unsent_attachments_not_removed", cleanupErr);
      }
    }
    return false;
  }
}
