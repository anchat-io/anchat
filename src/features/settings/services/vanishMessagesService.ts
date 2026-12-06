import { DROP_MESSAGE_RANGES_SQL, releaseMessageSeqs } from "@/data/repositories/messageRanges";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { ERASURE_CHECKPOINT_OWED } from "@/infrastructure/db/erasureCheckpoint";

async function forgetAttachmentsForConversation(conversationId: string): Promise<void> {
  const mod = await import("@/core/use-cases/attachments/forgetAttachments");
  return mod.forgetAttachmentsForConversation(conversationId);
}

async function forgetAttachmentsForMessages(messageIds: string[]): Promise<void> {
  const mod = await import("@/core/use-cases/attachments/forgetAttachments");
  return mod.forgetAttachmentsForMessages(messageIds);
}

interface VanishOptions {
  /** Also delete messages in GROUP and CHANNEL conversations (default: false) */
  includeGroupMessages?: boolean;
}

/**
 * Vanish only messages and direct conversations for a user
 * Used when user forgets their recovery phrase to ensure old (undecryptable)
 * content is removed for both them and others.
 *
 * NOTE: By default, messages in GROUP and CHANNEL conversations are NOT deleted because:
 * - They are encrypted with a shared symmetric key
 * - Other members can still decrypt them
 * - Only the user who reset keys loses access (until re-keyed)
 *
 * Set options.includeGroupMessages = true to also delete GROUP/CHANNEL messages.
 */
export async function vanishUserMessages(
  userId: string,
  options: VanishOptions = {},
): Promise<void> {
  const { includeGroupMessages = false } = options;

  console.log(
    `[VanishMessagesService] Vanishing messages for user: ${userId} (includeGroupMessages: ${includeGroupMessages})`,
  );

  const infra = getLocalFirstInfra();

  // 1. Get data needed before the transaction (read-only queries)
  const directConversations = await infra.db.getAll<{
    conversation_id: string;
  }>(
    `SELECT DISTINCT c.conversation_id
     FROM conversations c
     INNER JOIN conversation_participants cp ON cp.conversation_id = c.conversation_id
     WHERE c.conversation_type = 'DIRECT' AND cp.user_id = ?`,
    [userId],
  );

  // 1.5 Collect attachment CIDs and clear local cache BEFORE the transaction
  // so the network blob unpin queue is populated. Two sources:
  //  - All DM conversations being deleted (every attachment, both users).
  //  - In includeGroupMessages mode, the user's own messages in groups/channels.
  for (const conv of directConversations) {
    await forgetAttachmentsForConversation(conv.conversation_id);
  }
  if (includeGroupMessages) {
    const userMessageIds = await infra.db.getAll<{ message_id: string }>(
      "SELECT message_id FROM messages WHERE sender_id = ?",
      [userId],
    );
    if (userMessageIds.length > 0) {
      await forgetAttachmentsForMessages(userMessageIds.map(r => r.message_id));
    }
  } else {
    const userDirectMessageIds = await infra.db.getAll<{ message_id: string }>(
      `SELECT message_id FROM messages
       WHERE sender_id = ?
         AND conversation_id IN (
           SELECT conversation_id FROM conversations WHERE conversation_type = 'DIRECT'
         )`,
      [userId],
    );
    if (userDirectMessageIds.length > 0) {
      await forgetAttachmentsForMessages(userDirectMessageIds.map(r => r.message_id));
    }
  }

  // 2. Build transaction operations - all DB writes in one atomic operation
  // Note: SDK uses 'args' not 'params' for transaction operations
  // `release` reads the positions of the rows about to go and splits the held
  // ranges around them: a range never claims a row that is gone.
  type TransactionOp =
    | { kind: "exec"; sql: string; args: any[] }
    | { kind: "release"; sql: string; args: any[] };
  const operations: TransactionOp[] = [];

  // Delete messages based on options
  if (includeGroupMessages) {
    operations.push({
      kind: "release",
      sql: "SELECT conversation_id, created_seq FROM messages WHERE sender_id = ?",
      args: [userId],
    });
    // Delete ALL messages by this user (DIRECT + GROUP + CHANNEL)
    operations.push({
      kind: "exec",
      sql: "DELETE FROM messages WHERE sender_id = ?",
      args: [userId],
    });
  } else {
    operations.push({
      kind: "release",
      sql: `SELECT conversation_id, created_seq FROM messages
            WHERE sender_id = ?
            AND conversation_id IN (
              SELECT conversation_id FROM conversations
              WHERE conversation_type = 'DIRECT'
            )`,
      args: [userId],
    });
    // Delete messages ONLY in DIRECT conversations
    operations.push({
      kind: "exec",
      sql: `DELETE FROM messages
            WHERE sender_id = ?
            AND conversation_id IN (
              SELECT conversation_id FROM conversations
              WHERE conversation_type = 'DIRECT'
            )`,
      args: [userId],
    });
  }

  // Delete message metadata
  operations.push({
    kind: "exec",
    sql: "DELETE FROM message_receipts WHERE user_id = ?",
    args: [userId],
  });
  operations.push({
    kind: "exec",
    sql: "DELETE FROM message_reactions WHERE user_id = ?",
    args: [userId],
  });

  // Update user status
  operations.push({
    kind: "exec",
    sql: "UPDATE users SET status = 'OFFLINE', is_active = 0 WHERE user_id = ?",
    args: [userId],
  });

  // Delete DM conversations, participants, and remaining messages
  for (const conv of directConversations) {
    // The conversation goes whole, and what this device held of it with it.
    operations.push({
      kind: "exec",
      sql: DROP_MESSAGE_RANGES_SQL,
      args: [conv.conversation_id],
    });
    operations.push({
      kind: "exec",
      sql: "DELETE FROM messages WHERE conversation_id = ?",
      args: [conv.conversation_id],
    });
    operations.push({
      kind: "exec",
      sql: "DELETE FROM conversation_participants WHERE conversation_id = ?",
      args: [conv.conversation_id],
    });
    // The chat's privacy exceptions go with it.
    operations.push({
      kind: "exec",
      sql: "DELETE FROM conversation_privacy_exceptions WHERE conversation_id = ?",
      args: [conv.conversation_id],
    });
    operations.push({
      kind: "exec",
      sql: "DELETE FROM conversations WHERE conversation_id = ?",
      args: [conv.conversation_id],
    });
  }

  // 3. Execute all operations in a single atomic LocalDb transaction.
  try {
    await infra.db.runInTransaction(async tx => {
      for (const op of operations) {
        if (op.kind === "release") {
          await releaseMessageSeqs(
            tx,
            await tx.getAll<{ conversation_id: string; created_seq: number | null }>(
              op.sql,
              op.args as readonly any[],
            ),
          );
        } else {
          await tx.execute(op.sql, op.args as readonly any[]);
        }
      }
      // The deleted rows' earlier page images stay in the WAL until a checkpoint: owed by this commit, durably (LocalDb writes the debt
      // in this transaction).
      tx.emit(ERASURE_CHECKPOINT_OWED);
    });
    console.log(`[VanishMessagesService] ✓ Transaction committed successfully`);
  } catch (error) {
    console.error("[VanishMessagesService] Transaction failed - all changes rolled back:", error);
    throw new Error(`Failed to vanish messages for user ${userId}: ${(error as Error).message}`);
  }

  // 4. Cross-device propagation runs through the account.vanish outbox op
  // (enqueued by useSettings().vanishAccount()). The server-side apply
  // handler fans `account.purged` / "conversation.deleted" events back out to
  // the affected users, so we no longer need to publish
  // anything client-side here.
  // (Local change emitter events are fired by the repos inside the txn above.)

  console.log(`[VanishMessagesService] ✓ Successfully vanished messages and DMs for ${userId}`);
}
