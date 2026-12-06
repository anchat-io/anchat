/**
 * Pending Chat-Search Open Store
 *
 * Module-level store for telling ChatScreen "open the in-chat search bar"
 * when navigating back from GroupProfileScreen. Mirrors the existing
 * `pendingRoomSelection` pattern — the Search button in group info sets
 * this flag, then `router.back()`s to chat. ChatScreen reads + clears it
 * inside `useFocusEffect`.
 */

let pendingConversationId: string | null = null;

/** Mark a conversation as needing the in-chat search bar open on next focus. */
export function setPendingChatSearchOpen(conversationId: string | null): void {
  pendingConversationId = conversationId;
}

/** Consume (read + clear) the flag — call once per focus. */
export function consumePendingChatSearchOpen(): string | null {
  const value = pendingConversationId;
  pendingConversationId = null;
  return value;
}
