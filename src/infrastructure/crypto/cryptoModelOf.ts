/**
 * Which crypto model a conversation is under, as THIS device can tell it, with
 * the two ways of not knowing kept apart (`groupCrypto.model_unknown`).
 *
 * - `unknown`: the device holds the conversation's row and the row carries no
 *   model (it was born from an event that did not say, `ConversationRepository`).
 *   An event that names the model corrects it. A real fault of what was synced.
 * - `not-stored`: the device holds NO row for the conversation, and no parent
 *   group to inherit from. The question was asked about something that is not
 *   here (a conversation erased from the device, or one whose row has not landed
 *   yet): no model is missing, the conversation is.
 *
 * Both refuse a send and a reconcile; they are not the same line in the log.
 *
 * A ROOM keeps its group's bargain (`room-create` copies the column; `insertLocal`
 * applies the same rule). It is a room when a `group_rooms` row says so — not
 * when its own conversation row says CHANNEL: a room copy lands in `group_rooms`
 * alone, and asking only the conversation row left a room whose row had not
 * landed refused although its parent could answer.
 */
export const CRYPTO_MODEL_NOT_STORED = "not-stored";

export interface CryptoModelSources {
  findConversation(conversationId: string): Promise<{ crypto_model: string | null } | null>;
  parentGroupOf(conversationId: string): Promise<string | null>;
}

export async function cryptoModelOf(
  sources: CryptoModelSources,
  conversationId: string,
): Promise<string> {
  const row = await sources.findConversation(conversationId);
  const own = row?.crypto_model ?? null;
  if (own !== null && own !== "unknown") return own;
  const parentId = await sources.parentGroupOf(conversationId);
  if (parentId) {
    const parent = await sources.findConversation(parentId);
    if (parent?.crypto_model) return parent.crypto_model;
  }
  return row ? "unknown" : CRYPTO_MODEL_NOT_STORED;
}
