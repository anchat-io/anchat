/**
 * Pending Room Selection Store
 *
 * Simple module-level store for passing room selection when navigating back
 * from GroupProfileScreen to ChatScreen.
 *
 * This avoids the issue of stacking duplicate screens when using router.push()
 * to navigate back to a chat with a specific room selected.
 */

let pendingRoomConversationId: string | null = null;

/**
 * Set the pending room selection
 * Call this before router.back() when navigating from GroupProfile to a room
 */
export function setPendingRoomSelection(roomConversationId: string | null): void {
  pendingRoomConversationId = roomConversationId;
}

/**
 * Get and clear the pending room selection
 * Returns the pending selection and clears it (one-time read)
 */
export function consumePendingRoomSelection(): string | null {
  const selection = pendingRoomConversationId;
  pendingRoomConversationId = null;
  return selection;
}
