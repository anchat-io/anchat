/**
 * Who to offer a Wallet Cloak exception to, after you shared your address.
 * Pure, so the decision is testable on its own.
 */

export interface ShareRecipient {
  conversationId: string;
  displayName: string;
}

/**
 * Nobody while Wallet Cloak is off — they already see you. Otherwise the
 * recipients whose chat has no Wallet Cloak exception yet.
 */
export function recipientsToOffer(
  recipients: readonly ShareRecipient[],
  cloakOn: boolean,
  exemptConversationIds: ReadonlySet<string>,
): ShareRecipient[] {
  if (!cloakOn) return [];
  return recipients.filter(r => !exemptConversationIds.has(r.conversationId));
}
