/**
 * How many messages of ours sit in a conversation that has not landed.
 *
 * A conversation the server REFUSED to create is taken back with everything
 * written into it (`rollbackFailedGroupConversation`): it exists nowhere else,
 * and the messages cannot reach a conversation that is not there. Those messages
 * are the user's words, so they are counted BEFORE the rollback and the user is
 * told how many went with the conversation — never deleted without a word. Only
 * a refusal gets here: a creation that ran out of attempts is parked, and its
 * messages stay (`useOutboxFailureHandler`).
 *
 * `getFresh`: the messages were written moments ago on the write connection.
 */

import type { LocalDb } from "@/infrastructure/db";

export async function countUnsentMessages(
  conversationId: string,
  db: Pick<LocalDb, "getFresh">,
): Promise<number> {
  const row = await db.getFresh<{ n: number }>(
    `SELECT COUNT(*) AS n FROM messages
      WHERE conversation_id = ? AND client_status IN ('PENDING', 'PARKED', 'FAILED')`,
    [conversationId],
  );
  return row?.n ?? 0;
}
