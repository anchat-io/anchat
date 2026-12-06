/**
 * useViewportSeenTracking
 *
 * Auto-marks reactions + mentions as "seen" when the message that carries them
 * scrolls into the visible viewport — no need to tap the reaction/mention pill.
 *
 * ## Why contiguous-prefix, not "mark to newest visible"
 * The seen state is a single per-conversation watermark (last_seen_reaction_at /
 * last_seen_mention_at): advancing it to timestamp T marks EVERY item with
 * created_at/sent_at ≤ T as seen. If we naively advanced to the newest visible
 * item, opening the chat (newest messages visible first) would instantly clear
 * older reactions/mentions the user never actually looked at — silent
 * notification loss.
 *
 * Instead we accumulate the set of message_ids that have genuinely been in the
 * viewport (≥50% for a short dwell), and advance each watermark only across the
 * longest OLDEST-FIRST prefix of the unread list whose messages have all been
 * viewed. This never marks an unseen item as seen, and it walks the watermark up
 * one item at a time exactly like the existing mark-to-oldest pill tap — the two
 * stay consistent. Trade-off: an unread item you're looking at won't clear until
 * every OLDER unread item has also been viewed; the pill (mark-to-oldest) remains
 * the way to burn down out-of-order. That's the safe direction (under-clear, not
 * over-clear).
 *
 * ## Coalescing
 * A scroll burst fires onViewableItemsChanged many times; we only accumulate the
 * viewed ids synchronously and debounce the actual cursor advance, so a fast
 * scroll over 20 items collapses into at most one markReactionsAsSeen + one
 * markMentionsAsSeen outbox write.
 *
 * ## Own-message safety
 * `unreadReactions` (reactions BY OTHERS on MY messages) and `unreadMentions`
 * (messages BY OTHERS mentioning me) are already correctly filtered upstream —
 * this hook never sees the user's own reactions/mentions, so the optimistic
 * own-message path is untouched.
 */

import { useCallback, useEffect, useMemo, useRef } from "react";
import type { ViewToken } from "react-native";

interface UnreadReactionItem {
  message_id: string;
  created_at?: string;
}

interface UnreadMentionItem {
  message_id: string;
  sent_at?: string;
}

interface ListItem {
  type: "message" | "date_separator" | "unread_separator";
  data: unknown;
}

interface UseViewportSeenTrackingOptions {
  conversationId: string;
  /** Unread reactions on MY messages, from useChatFlow (sorted oldest-first). */
  unreadReactions: UnreadReactionItem[];
  /** Unread mentions of me, from useUnreadMentions (sorted oldest-first). */
  unreadMentions: UnreadMentionItem[];
  /** Advance last_seen_reaction_at (no arg = now). Local + outbox + cross-device. */
  markReactionsAsSeen: (timestamp?: string) => void | Promise<void>;
  /** Advance last_seen_mention_at (no arg = now). */
  markMentionsAsSeen: (timestamp?: string) => void | Promise<void>;
  /** Disable while the user is actively jumping (pill tap / deep-link scroll). */
  enabled?: boolean;
}

const DEBOUNCE_MS = 400;

/**
 * Longest oldest-first prefix of `items` whose every message_id is in `viewed`.
 * Returns the timestamp (via `getTs`) of the last item of that prefix, or null
 * if the very first (oldest) unread item hasn't been viewed yet.
 */
function contiguousViewedWatermark<T extends { message_id: string }>(
  items: T[],
  viewed: Set<string>,
  getTs: (item: T) => string | undefined,
): string | null {
  let watermark: string | null = null;
  for (const item of items) {
    if (!viewed.has(item.message_id)) break; // prefix ends at first unviewed
    const ts = getTs(item);
    if (ts) watermark = ts.replace(" ", "T");
  }
  return watermark;
}

export function useViewportSeenTracking({
  conversationId,
  unreadReactions,
  unreadMentions,
  markReactionsAsSeen,
  markMentionsAsSeen,
  enabled = true,
}: UseViewportSeenTrackingOptions) {
  // Latest inputs read from a ref so the onViewableItemsChanged identity stays
  // STABLE — React Native throws "Changing onViewableItemsChanged on the fly is
  // not supported" if the callback (or viewabilityConfig) identity changes.
  const latest = useRef({
    unreadReactions,
    unreadMentions,
    markReactionsAsSeen,
    markMentionsAsSeen,
    enabled,
  });
  latest.current = {
    unreadReactions,
    unreadMentions,
    markReactionsAsSeen,
    markMentionsAsSeen,
    enabled,
  };

  // message_ids that have entered the viewport this session, per conversation.
  const viewedIdsRef = useRef<Set<string>>(new Set());
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Reset the viewed set when the conversation changes — a message_id is only
  // meaningful within its own conversation, and stale ids would falsely satisfy
  // the prefix check after a switch.
  useEffect(() => {
    viewedIdsRef.current = new Set();
    if (flushTimerRef.current) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
  }, [conversationId]);

  useEffect(
    () => () => {
      if (flushTimerRef.current) clearTimeout(flushTimerRef.current);
    },
    [],
  );

  const flush = useCallback(() => {
    flushTimerRef.current = null;
    const {
      unreadReactions: reactions,
      unreadMentions: mentions,
      markReactionsAsSeen: markReactions,
      markMentionsAsSeen: markMentions,
      enabled: isEnabled,
    } = latest.current;
    if (!isEnabled) return;
    const viewed = viewedIdsRef.current;

    if (reactions.length > 0) {
      const ts = contiguousViewedWatermark(reactions, viewed, r => r.created_at);
      if (ts) void markReactions(ts);
    }
    if (mentions.length > 0) {
      const ts = contiguousViewedWatermark(mentions, viewed, m => m.sent_at);
      if (ts) void markMentions(ts);
    }
  }, []);

  const scheduleFlush = useCallback(() => {
    if (flushTimerRef.current) clearTimeout(flushTimerRef.current);
    flushTimerRef.current = setTimeout(flush, DEBOUNCE_MS);
  }, [flush]);

  // STABLE across renders (see `latest` above). Reads only refs.
  const onViewableItemsChanged = useRef(({ viewableItems }: { viewableItems: ViewToken[] }) => {
    if (!latest.current.enabled) return;
    let added = false;
    for (const token of viewableItems) {
      if (!token.isViewable) continue;
      const item = token.item as ListItem | undefined;
      if (!item || item.type !== "message") continue;
      const messageId = (item.data as { message_id?: string } | null)?.message_id;
      if (!messageId) continue;
      if (!viewedIdsRef.current.has(messageId)) {
        viewedIdsRef.current.add(messageId);
        added = true;
      }
    }
    if (added) scheduleFlush();
  }).current;

  // ≥50% of the row visible for a short dwell before it counts as "seen" — a
  // fast flick past a message doesn't mark it. Stable identity (ref).
  //
  // waitForInteraction: TRUE is load-bearing. Without it, a message
  // that is ALREADY on screen at mount (the common case: a reaction/mention on
  // one of the newest messages, which paint first) counts as "seen" ~350ms
  // after open with NO user scroll → the watermark advances → unreadCount drops
  // to 0 → the ReactionNotification / MentionNotification pill (visible={count>0})
  // vanishes before the user can even register it. That defeats the pill's whole
  // purpose (alert + tap-to-jump). Gating on interaction means auto-mark engages
  // only after the user's FIRST scroll — the pill survives conversation-open and
  // clears as the user actually scrolls through the reacted messages, which is
  // exactly the pill's intent. The pill (tap-to-jump / long-press mark-all) stays the
  // way to clear without scrolling.
  const viewabilityConfig = useRef({
    itemVisiblePercentThreshold: 50,
    minimumViewTime: 350,
    waitForInteraction: true,
  }).current;

  return useMemo(
    () => ({ onViewableItemsChanged, viewabilityConfig }),
    [onViewableItemsChanged, viewabilityConfig],
  );
}
