/**
 * Warm cache of the last computed pinned-message views per conversation.
 *
 * Lives in its own leaf module (no runtime imports) so both usePinnedMessages
 * (which fills + reads it) and useMessages.clearMessageCaches (which clears it on
 * logout / clear-cache) can depend on it WITHOUT a circular import —
 * usePinnedMessages already imports the decrypt helpers from useMessages, so the
 * reverse edge would form a cycle.
 *
 * Re-opening a chat paints the pinned banner from the previous result on the
 * first frame instead of flashing empty while the async local-DB recompute runs.
 * The recompute still runs on every mount and overwrites the entry — the local DB
 * stays the single source of truth; this is only a first-frame warm start, the
 * same cache-first pattern the chat list uses for decrypted rows. Process-lifetime.
 */
import type { PinnedMessageView } from "./usePinnedMessages";

const cache = new Map<string, PinnedMessageView[]>();

export function getPinnedViewCache(conversationId: string): PinnedMessageView[] | undefined {
  return cache.get(conversationId);
}

export function setPinnedViewCache(conversationId: string, views: PinnedMessageView[]): void {
  cache.set(conversationId, views);
}

export function clearPinnedViewCache(): void {
  cache.clear();
}

export function forgetPinnedView(conversationId: string): void {
  cache.delete(conversationId);
}
