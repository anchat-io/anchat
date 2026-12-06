/**
 * useUnreadMentions — local-first wrapper.
 * Lists messages in a conversation that mention the current user and were
 * sent after the participant's `last_seen_mention_at`.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { keepIfSame } from "@/shared/sameList";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { routeSeenCursor } from "@/core/use-cases/conversations/seenCursor";

interface UnreadMention {
  message_id: string;
  sender_id: string;
  sent_at: string;
  metadata: string;
}

interface UseUnreadMentionsOptions {
  conversationId: string;
  userId: string;
}

interface UseUnreadMentionsReturn {
  unreadMentions: UnreadMention[];
  unreadCount: number;
  loading: boolean;
  markAsSeen: (beforeTimestamp?: string) => Promise<void>;
  refresh: () => Promise<void>;
}

export function useUnreadMentions({
  conversationId,
  userId,
}: UseUnreadMentionsOptions): UseUnreadMentionsReturn {
  const [unreadMentions, setUnreadMentions] = useState<UnreadMention[]>([]);
  const [loading, setLoading] = useState(false);
  const loadedOnce = useRef(false);

  const load = useCallback(async () => {
    if (!conversationId || !userId) return;
    let infra;
    try {
      infra = getLocalFirstInfra();
    } catch {
      return;
    }
    try {
      // Only the first read is "loading" (the toggle was two chat renders per event).
      if (!loadedOnce.current) setLoading(true);
      const participant = await infra.participantRepo.find(conversationId, userId);
      const lastSeen = participant?.last_seen_mention_at ?? null;

      const rows = await infra.db.getAll<UnreadMention>(
        lastSeen
          ? `SELECT m.message_id, m.sender_id, m.sent_at, m.metadata
             FROM messages m
             WHERE m.conversation_id = ?
               AND m.sender_id != ?
               AND m.deleted_at IS NULL
               AND m.metadata IS NOT NULL
               AND m.metadata LIKE '%mentioned_user_ids%'
               AND REPLACE(m.sent_at, ' ', 'T') > ?
             ORDER BY m.sent_at ASC`
          : `SELECT m.message_id, m.sender_id, m.sent_at, m.metadata
             FROM messages m
             WHERE m.conversation_id = ?
               AND m.sender_id != ?
               AND m.deleted_at IS NULL
               AND m.metadata IS NOT NULL
               AND m.metadata LIKE '%mentioned_user_ids%'
             ORDER BY m.sent_at ASC`,
        lastSeen ? [conversationId, userId, lastSeen] : [conversationId, userId],
      );

      const filtered = rows.filter(m => {
        try {
          const meta = JSON.parse(m.metadata);
          return (meta.mentioned_user_ids || []).includes(userId);
        } catch {
          return false;
        }
      });
      setUnreadMentions(prev => keepIfSame(prev, filtered, m => `${m.message_id}|${m.sent_at}`));
      loadedOnce.current = true;
    } finally {
      setLoading(false);
    }
  }, [conversationId, userId]);

  useEffect(() => {
    void load();
    let infra;
    try {
      infra = getLocalFirstInfra();
    } catch {
      return;
    }
    const off1 = infra.emitter.on(`messages_changed:${conversationId}`, () => void load());
    const off2 = infra.emitter.on(`participants_changed:${conversationId}`, () => void load());
    return () => {
      off1();
      off2();
    };
  }, [conversationId, load]);

  const markAsSeen = useCallback(
    async (beforeTimestamp?: string) => {
      if (!conversationId || !userId) return;
      const infra = getLocalFirstInfra();
      const ts = beforeTimestamp || new Date().toISOString();
      await infra.db.runInTransaction(async tx => {
        await infra.participantRepo.updateLastSeenMentionAt(userId, conversationId, ts, tx);
        // The cursor reaches a fresh device / re-login by the route the
        // conversation has (a server op, or the account's own record for a private group).
        await routeSeenCursor(
          tx,
          { outbox: infra.outboxRepo, records: infra.accountRecords },
          { conversationId, userId, field: "mention", at: ts },
        );
        // Refresh the chats-screen list badge on THIS device immediately —
        // useSummaries recomputes unreadMentionCount only on global emits
        // (mention + reaction counts share one query; this global reload
        // recomputes both). Without it the acting device's list clears only
        // after the cross-device echo round-trips back.
        tx.emit("reactions_changed_global");
      });
      setUnreadMentions(prev => prev.filter(m => m.sent_at.replace(" ", "T") > ts));
    },
    [conversationId, userId],
  );

  return useMemo(
    () => ({
      unreadMentions,
      unreadCount: unreadMentions.length,
      loading,
      markAsSeen,
      refresh: load,
    }),
    [unreadMentions, loading, markAsSeen, load],
  );
}
