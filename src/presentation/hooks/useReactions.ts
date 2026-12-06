/**
 * useReactions — per-conversation reactive view of message reactions.
 *
 * Subscribes to a SINGLE `reactions_changed_conv:${conversationId}` topic
 * for the whole visible-message window, regardless of how many messages
 * are on screen. Previously this hook subscribed to N per-messageId
 * topics and tore them all down + rebuilt on every messages array change
 * — creating a gap where in-flight reaction events were silently lost
 * and a 50-message-sequential SELECT that visibly delayed reaction
 * display (Bug: "reactions appear with delay; need to leave + re-enter
 * chat"). The conversation-scoped emit pattern matches the industry
 * convention and the existing `participants_changed`/
 * `messages_changed` pattern used elsewhere in this codebase.
 *
 * Reads use a single batched SELECT (`WHERE message_id IN (...)`).
 */

import type { MessageReaction as Reaction } from "@/db/types";
import type { ReactionRow } from "@/data/repositories/MessageReactionRepository";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { keepIfSame } from "@/shared/sameList";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { routeSeenCursor } from "@/core/use-cases/conversations/seenCursor";
import { toggleReaction as toggleReactionUseCase } from "@/core/use-cases/messages/reactions";

interface UseReactionsOptions {
  conversationId: string;
  currentUserId: string;
  messageIds: string[];
}

interface GroupedReaction {
  emoji: string;
  count: number;
  /** All users who reacted with this emoji. */
  users: string[];
  /** Whether the current user is in `users`. Drives active-pill styling. */
  hasReacted: boolean;
  /** Per-reactor metadata for the group "who reacted" popup. */
  detailedUsers: { user_id: string; created_at: string }[];
}

interface UseReactionsReturn {
  reactions: Reaction[];
  /**
   * Reactions by others on this user's messages that are newer than the read
   * cursor, for the WHOLE conversation — not just the loaded window.
   *
   * `reactions` above is window-scoped on purpose: it renders the pills on
   * visible rows, and there is nothing to render for a row that is not there.
   * The unread INDICATOR is the opposite question — it exists to point at a
   * reaction you cannot see — so deriving it from the same window made it blind
   * to the only case it is for. Oldest first: the caller jumps to the
   * earliest unread.
   */
  unreadReactions: Reaction[];
  loading: boolean;
  error: Error | null;
  lastSeenReactionAt: string | null;
  addReaction: (messageId: string, emoji: string) => Promise<void>;
  toggleReaction: (messageId: string, emoji: string) => Promise<void>;
  getReactionsForMessage: (messageId: string) => Reaction[];
  getGroupedReactionsForMessage: (messageId: string) => GroupedReaction[];
  markReactionsAsSeen: (timestamp?: string) => Promise<void>;
  refresh: () => Promise<void>;
}

function rowToReaction(r: ReactionRow): Reaction {
  // The legacy Reaction type (db/types) lacks client_status/server_seq, so
  // narrow + cast through unknown.
  return {
    reaction_id: r.reaction_id,
    message_id: r.message_id,
    user_id: r.user_id,
    emoji: r.emoji,
    created_at: r.created_at,
  } as unknown as Reaction;
}

/** Everything a reaction draws, for `keepIfSame`. */
const reactionKey = (r: Reaction): string => {
  const x = r as unknown as Record<string, unknown>;
  return `${x.reaction_id}|${x.message_id}|${x.user_id}|${x.emoji}|${x.created_at}`;
};

export function useReactions({
  conversationId,
  currentUserId,
  messageIds,
}: UseReactionsOptions): UseReactionsReturn {
  const [reactions, setReactions] = useState<Reaction[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [lastSeenReactionAt, setLastSeenReactionAt] = useState<string | null>(null);
  const [unreadReactions, setUnreadReactions] = useState<Reaction[]>([]);
  // Bump to force a refetch from event listeners + manual refresh(). Sharing
  // a single trigger across both code paths keeps the dependency list of the
  // fetch effect small.
  const [refetchSeq, setRefetchSeq] = useState(0);
  const triggerRefetch = useCallback(() => setRefetchSeq(s => s + 1), []);
  const loadedOnce = useRef(false);

  const messageIdsKey = useMemo(() => messageIds.slice().sort().join("|"), [messageIds]);

  // ---- Subscription: one per conversation, stable across messageIds changes
  useEffect(() => {
    if (!conversationId) return;
    let infra: ReturnType<typeof getLocalFirstInfra>;
    try {
      infra = getLocalFirstInfra();
    } catch {
      return;
    }
    const off = infra.emitter.on(`reactions_changed_conv:${conversationId}`, () => {
      triggerRefetch();
    });
    return () => off();
  }, [conversationId, triggerRefetch]);

  // ---- Fetch on conversation/window/event change
  //
  // CRITICAL: reactions + last_seen_reaction_at MUST land in the same React
  // commit. Previously this awaited reactions, called setReactions, THEN
  // awaited participant, THEN setLastSeenReactionAt — React re-rendered in
  // the gap with new reactions but null lastSeen, and every reaction briefly
  // counted as unread (the "7 flickers then settles" badge bug).
  // Promise.all + a single render after both resolve fixes it: shallow batching
  // in React 18+ collapses the two setX calls into one commit.
  //
  // NOT gated on `messageIds.length`. It used to bail when the window was empty,
  // which is fine for the pills — there is nothing to draw them on — but the
  // unread INDICATOR is conversation-wide and must still be answered. An empty
  // or not-yet-loaded window is precisely when a reaction further back is the
  // only thing there is to say.
  useEffect(() => {
    if (!conversationId) {
      setReactions([]);
      setUnreadReactions([]);
      setLastSeenReactionAt(null);
      return;
    }
    let cancelled = false;
    let infra: ReturnType<typeof getLocalFirstInfra>;
    try {
      infra = getLocalFirstInfra();
    } catch {
      return;
    }

    const fetch = async (): Promise<void> => {
      try {
        // Only the first read is "loading": a re-read on an event keeps what is drawn (the true→false toggle was two chat renders per event).
        if (!loadedOnce.current) setLoading(true);
        const [rows, myParticipant] = await Promise.all([
          messageIds.length > 0
            ? infra.reactionRepo.listByMessageIds(messageIds)
            : Promise.resolve([]),
          infra.participantRepo.find(conversationId, currentUserId),
        ]);
        const lastSeen = myParticipant?.last_seen_reaction_at ?? null;
        // Sequential, not parallel: the cursor is an INPUT to this query, and
        // running it against a stale one is how the badge used to flicker.
        const unread = await infra.reactionRepo.listUnreadOnMyMessages(
          conversationId,
          currentUserId,
          lastSeen,
        );
        if (cancelled) return;
        // All three in one tick — React 18 batches them into a single commit,
        // which is what the note above is protecting.
        setReactions(prev => keepIfSame(prev, rows.map(rowToReaction), reactionKey));
        setLastSeenReactionAt(lastSeen);
        setUnreadReactions(prev => keepIfSame(prev, unread.map(rowToReaction), reactionKey));
        setError(null);
        loadedOnce.current = true;
      } catch (e) {
        if (!cancelled) setError(e as Error);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void fetch();
    return () => {
      cancelled = true;
    };
  }, [conversationId, currentUserId, messageIdsKey, refetchSeq]);

  // External writers (e.g. markReactionsAsSeen on another device,
  // participant added/removed from a group) bump last_seen_reaction_at via
  // the participants_changed event. Without this subscription a remote
  // "mark all reactions seen" wouldn't reflect locally until the next
  // reactions_changed_conv ping, causing a stale badge on this device.
  useEffect(() => {
    if (!conversationId) return;
    let infra: ReturnType<typeof getLocalFirstInfra>;
    try {
      infra = getLocalFirstInfra();
    } catch {
      return;
    }
    const off = infra.emitter.on(`participants_changed:${conversationId}`, () => triggerRefetch());
    return () => off();
  }, [conversationId, triggerRefetch]);

  const addReaction = useCallback(
    async (messageId: string, emoji: string): Promise<void> => {
      const infra = getLocalFirstInfra();
      await toggleReactionUseCase(
        { messageId, conversationId, userId: currentUserId, emoji },
        { db: infra.db, reactionRepo: infra.reactionRepo, outbox: infra.outboxRepo },
      );
    },
    [conversationId, currentUserId],
  );

  const toggleReaction = addReaction;

  const getReactionsForMessage = useCallback(
    (messageId: string): Reaction[] =>
      reactions.filter(r => (r as unknown as { message_id: string }).message_id === messageId),
    [reactions],
  );

  const getGroupedReactionsForMessage = useCallback(
    (messageId: string): GroupedReaction[] => {
      const filtered = reactions.filter(
        r => (r as unknown as { message_id: string }).message_id === messageId,
      );
      const grouped = new Map<string, GroupedReaction>();
      for (const r of filtered) {
        const emoji = (r as unknown as { emoji: string }).emoji;
        const uid = (r as unknown as { user_id: string }).user_id;
        const ts = (r as unknown as { created_at: string }).created_at;
        const existing = grouped.get(emoji);
        if (existing) {
          existing.count++;
          existing.users.push(uid);
          existing.detailedUsers.push({ user_id: uid, created_at: ts });
          if (uid === currentUserId) existing.hasReacted = true;
        } else {
          grouped.set(emoji, {
            emoji,
            count: 1,
            users: [uid],
            hasReacted: uid === currentUserId,
            detailedUsers: [{ user_id: uid, created_at: ts }],
          });
        }
      }
      return Array.from(grouped.values());
    },
    [reactions, currentUserId],
  );

  const markReactionsAsSeen = useCallback(
    async (timestamp?: string): Promise<void> => {
      const infra = getLocalFirstInfra();
      const ts = timestamp ?? new Date().toISOString();
      await infra.db.runInTransaction(async tx => {
        await infra.participantRepo.updateLastSeenReactionAtIfExists(
          currentUserId,
          conversationId,
          ts,
          tx,
        );
        // The cursor reaches a fresh device / re-login by the route the
        // conversation has (a server op, or the account's own record for a private group).
        await routeSeenCursor(
          tx,
          { outbox: infra.outboxRepo, records: infra.accountRecords },
          { conversationId, userId: currentUserId, field: "reaction", at: ts },
        );
        // Refresh the chats-screen list badge on THIS device immediately —
        // useSummaries recomputes unreadReactionCount only on global emits.
        // Without this the acting device's list clears only after the
        // cross-device echo round-trips back.
        tx.emit("reactions_changed_global");
      });
      setLastSeenReactionAt(ts);
      // Retire the same rows the cursor just covered, in the same commit.
      // Moving the cursor alone left the indicator up until the next refetch,
      // so it lingered after the very tap that was meant to clear it.
      setUnreadReactions(prev => prev.filter(r => (r.created_at ?? "").replace(" ", "T") > ts));
    },
    [conversationId, currentUserId],
  );

  const refresh = useCallback(async (): Promise<void> => {
    triggerRefetch();
  }, [triggerRefetch]);

  return {
    reactions,
    unreadReactions,
    loading,
    error,
    lastSeenReactionAt,
    addReaction,
    toggleReaction,
    getReactionsForMessage,
    getGroupedReactionsForMessage,
    markReactionsAsSeen,
    refresh,
  };
}
