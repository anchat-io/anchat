/**
 * useMessages.sending — local-first wrapper.
 *
 * The full optimistic/encryption/cache pipeline that lived here is now owned
 * by the `sendTextMessage` use case (see core/use-cases/messages). This file
 * only exports the helper other features still call directly:
 * `sendDirectTextMessage`, used by wallet screens to drop a message in a 1:1
 * conversation. It goes through the local outbox + sync engine, so retries and
 * delivery are handled by the new infrastructure.
 */

import { generateUUID } from "@/shared/uuid";
import { now } from "@/shared/database/timestamps";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { sendTextMessage } from "@/core/use-cases/messages";
import { trackUserSend } from "@/infrastructure/lifecycle/userSends";

/**
 * A send the user started (a payment's note): tracked from the call, before anything is awaited,
 * so a screen turned off right after it holds the vault for it as for any send (`userSends.ts`).
 */
export function sendDirectTextMessage(
  conversationId: string,
  userId: string,
  content: string,
): Promise<string> {
  // MUTATION: not tracked — a payment's note sent as the screen goes off waits for the unlock.
  return trackUserSend(writeDirectTextMessage(conversationId, userId, content));
}

async function writeDirectTextMessage(
  conversationId: string,
  userId: string,
  content: string,
): Promise<string> {
  const infra = getLocalFirstInfra();
  // Look up the other participant for direct encryption
  const other = await infra.db.get<{ user_id: string }>(
    `SELECT user_id FROM conversation_participants
     WHERE conversation_id = ? AND user_id != ? AND left_at IS NULL
     LIMIT 1`,
    [conversationId, userId],
  );
  const { messageId } = await sendTextMessage(
    {
      conversationId,
      conversationType: "DIRECT",
      userId,
      text: content,
      recipientUserId: other?.user_id,
    },
    {
      db: infra.db,
      encryption: infra.encryption,
      directCrypto: infra.directCrypto,
      groupCrypto: infra.groupCrypto,
      messageRepo: infra.messageRepo,
      receiptRepo: infra.receiptRepo,
      outbox: infra.outboxRepo,
    },
  );
  return messageId;
}
