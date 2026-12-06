/**
 * useChatFlow Hook
 * Manages chat screen logic and state
 */

import { keepIfSameRow } from "@/shared/sameList";
import { POSITION_PER_MS } from "@/infrastructure/delivery/dmClock";
import { logger } from "@/infrastructure/logger";
import { freshReader } from "@/infrastructure/sync/deviceOnlyConversation";
import { readByAnyMember, type OtherMemberCursor } from "@/shared/readByMember";
import type { ContentType, Conversation, Message, User } from "@/db/types";
import { useConversationsContext } from "@/contexts/ConversationsContext";
import { useMessages, useReactions } from "@/presentation/hooks";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { useAuthUser } from "@/shared/hooks";
import { receiptStatusOf } from "@/shared/messageHelpers";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

// Extended message type. `rawReactions` + `sender` are bundled by
// MessageRepository.listByConversationEnriched and surface here via
// useMessages → useChatFlow → MessageBubble in a single render commit.
import type { ReactionRow } from "@/data/repositories/MessageReactionRepository";
import type { SendHold } from "@/shared/suspensionOps";
type DecryptedMessage = Message & {
  attachments?: any[];
  isOptimistic?: boolean;
  tempId?: string;
  receiptStatus?: string;
  reactions?: any[]; // grouped (UI-shaped) reactions
  rawReactions?: ReactionRow[]; // raw rows for grouping
  sender?: User | null; // bundled sender row
  reactionUsers?: Record<string, User>; // bundled reactor user rows
  send_hold?: SendHold; // a send the account's suspension holds
};

// Warm cache for participant read-cursors, per (account, conversation). The
// receipt tick state (✓ SENT vs ✓✓ READ) is DERIVED from these cursors, but the
// cursor query is async — so on every open the cached messages painted instantly
// while the cursors arrived a beat later, flashing ✓ → ✓✓. Seeding the cursors
// synchronously from this cache on first render shows the final ✓✓ immediately.
// This is the SAME instant-open pattern as useMessages' windowCache, and stays
// honest the same way: write-only from the canonical DB read below, read only as
// the initial value, always reconciled by the load() that follows. Account-scoped
// key + non-sensitive (read positions only) + bounded; no logout clear needed.
/**
 * One member's read cursor, with the floor below which they could never have
 * seen a message (`join_seq`, their admission). `floor` is null where nothing
 * is below a floor: a public (archive) group, whose members read the whole
 * history, and a member with no floor (`join_seq` 0, e.g. a DM).
 */
interface MemberCursor {
  seq: number | null;
  floor: number | null;
}

const cursorCache = new Map<string, Map<string, MemberCursor>>();

function sameCursors(a: Map<string, MemberCursor>, b: Map<string, MemberCursor>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of b) {
    const w = a.get(k);
    if (!w || w.seq !== v.seq || w.floor !== v.floor) return false;
  }
  return true;
}
const CURSOR_CACHE_MAX = 50;

export function useChatFlow(conversationId: string | string[]) {
  const { userId } = useAuthUser();
  // Null once the account's stack is torn down under the open chat:
  // the cursors and the conversation watcher below wait for an infra.
  const infra = useInfra();

  // Normalize conversationId
  const normalizedConversationId = Array.isArray(conversationId)
    ? conversationId[0]
    : conversationId;

  // Single conversation-object source: the in-memory ConversationsContext list
  // (reactive, local-DB-backed — re-fetches on `conversations_changed`). Seeding
  // `conversation` synchronously from it means a re-opened chat paints WITHOUT
  // the old null-frame (the previous code reset to null then awaited
  // getConversationById). getConversationById below still reconciles against the
  // DB and covers ids not yet in the list (a room, or a just-accepted chat).
  const { getConversationById, conversations } = useConversationsContext();
  const seedConversation = (): Conversation | null =>
    conversations.find(c => c.conversation_id === normalizedConversationId) ?? null;

  // State
  const [conversation, setConversation] = useState<Conversation | null>(seedConversation);
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(() => seedConversation() == null);

  // Re-seed synchronously on conversation switch (mirrors useMessages /
  // useConversation) so the previous chat's conversation never lingers and a
  // warm hit paints instantly. load() below reconciles against the DB.
  const convSeedKeyRef = useRef(normalizedConversationId);
  if (convSeedKeyRef.current !== normalizedConversationId) {
    convSeedKeyRef.current = normalizedConversationId;
    const seed = seedConversation();
    setConversation(seed);
    setIsLoading(seed == null);
  }

  const {
    messages,
    loading: messagesLoading,
    sendMessage: sendOrchestratorMessage,
    addLocalOptimisticMessage: addLocalOptimisticMessageOrchestrator,
    updateOptimisticMessage: updateOptimisticMessageOrchestrator,
    removeOptimisticMessage: removeOptimisticMessageOrchestrator,
    deleteMessage: deleteOrchestratorMessage,
    deleteMessages: deleteOrchestratorMessages,
    editMessage: editOrchestratorMessage,
    sendAgain,
    loadMore: loadMoreOrchestrator,
    loadNewer,
    showAroundMessage,
    showFromSeq,
    returnToLatest,
    hasMore,
    olderFillFailed,
    newerEdge,
    isLive,
    viewEpoch,
    windowFloorSeq,
    heldRanges,
    markAsRead: markMessagesAsRead,
  } = useMessages({
    conversationId: normalizedConversationId,
    userId: userId || "",
    enableRealtime: true,
    decrypt: true,
  });

  // Compute visible message IDs for scoped reactions/receipts queries
  const messageIds = useMemo(
    () => messages.map((m: any) => m.message_id).filter(Boolean),
    [messages],
  );

  // useReactions kept ONLY for write actions (toggleReaction) + the unread
  // badge (lastSeenReactionAt + markReactionsAsSeen). Reads for render now
  // flow through msg.rawReactions which is bundled atomically with the
  // message via listByConversationEnriched — no more cascade between
  // "messages render" and "reaction pills appear".
  const { toggleReaction, reactions, unreadReactions, lastSeenReactionAt, markReactionsAsSeen } =
    useReactions({
      conversationId: normalizedConversationId,
      currentUserId: userId || "",
      messageIds,
    });

  // Read-state cursor per participant for this conversation. Replaces the
  // legacy per-message READ receipts model (feature #82). One row per
  // active participant, with the position of their read cursor
  // (`cp.last_read_seq`, migration 0068 — the cursor message itself may be
  // older than this device's history) so we can do a single position comparison per
  // message to compute receiptStatus + populate the GROUP "Seen by" modal.
  // Re-fetches when `participants_changed:<convId>` fires, which is the
  // emit advanceReadCursor uses (both local + apply-from-sync paths).
  // Account-scoped key for the warm cursor cache (see cursorCache above).
  const cursorCacheKey =
    userId && normalizedConversationId ? `${userId}:${normalizedConversationId}` : "";
  const [participantCursors, setParticipantCursors] = useState<Map<string, MemberCursor>>(
    () => (cursorCacheKey ? cursorCache.get(cursorCacheKey) : undefined) ?? new Map(),
  );
  // Re-seed synchronously on conversation/account switch (mirrors the
  // conversation re-seed above + useMessages' windowCache) so a re-opened chat
  // shows the final ✓✓ immediately rather than flashing ✓ → ✓✓ while load() runs.
  const cursorSeedKeyRef = useRef(cursorCacheKey);
  if (cursorSeedKeyRef.current !== cursorCacheKey) {
    cursorSeedKeyRef.current = cursorCacheKey;
    setParticipantCursors(
      (cursorCacheKey ? cursorCache.get(cursorCacheKey) : undefined) ?? new Map(),
    );
  }
  useEffect(() => {
    if (!normalizedConversationId || !infra) return;
    let cancelled = false;
    const load = async () => {
      // The floor rule: a member sees only what was sent after their admission, so a cursor
      // past an older message does not mean they read it (two messages
      // sent before the invitee accepted showed as seen the moment they opened the group).
      // A private group's floor for the ticks is the time of the head that accepted the member
      // (its log's projection, `joined_at`), as a position of the authors' clock. The server's
      // `join_seq` is 0 for a private group and says nothing.
      //
      // Read FRESH: this runs on `participants_changed`, i.e. right after a
      // cursor's commit, and the read connection may not see that commit yet. Read there, a
      // receipt that landed left the ticks one step behind until the chat was opened again
      // (public group, voice memo stuck at one tick).
      const rows = await infra.db.getAllFresh<{
        user_id: string;
        cursor_seq: number | null;
        join_seq: number;
        joined_at_seq: number | null;
        joined_at: string | null;
        crypto_model: string | null;
        conversation_type: string | null;
      }>(
        `SELECT cp.user_id, cp.last_read_seq AS cursor_seq, cp.join_seq, cp.joined_at_seq,
                cp.joined_at, c.crypto_model, c.conversation_type
         FROM conversation_participants cp
         LEFT JOIN conversations c ON c.conversation_id = cp.conversation_id
         WHERE cp.conversation_id = ? AND cp.left_at IS NULL`,
        [normalizedConversationId],
      );
      if (cancelled) return;
      // A room of a private group is one too: its member rows carry the group's floors (the
      // log's projection lays them, `projection.ts projectRooms`).
      const privateGroup =
        rows.length > 0 &&
        (rows[0].conversation_type === "GROUP" || rows[0].conversation_type === "CHANNEL") &&
        rows[0].crypto_model === "sender-keys";
      const next = new Map<string, MemberCursor>();
      for (const r of rows) {
        if (privateGroup) {
          // The log's projection: an ACCEPTED member's `joined_at` is the time of the head that
          // accepted it (`projection.ts`); the creator (`joined_at_seq` 0) has no floor.
          const at = r.joined_at_seq && r.joined_at_seq > 0 ? Date.parse(r.joined_at ?? "") : NaN;
          next.set(r.user_id, {
            seq: r.cursor_seq,
            floor: Number.isFinite(at) ? at * POSITION_PER_MS : null,
          });
          continue;
        }
        const floored = r.crypto_model !== "archive" && r.join_seq > 0;
        next.set(r.user_id, { seq: r.cursor_seq, floor: floored ? r.join_seq : null });
      }
      // Write-through to the warm cache so the NEXT open of this chat seeds the
      // correct tick state on its first render (drift-corrected by this load).
      if (cursorCacheKey) {
        if (!cursorCache.has(cursorCacheKey) && cursorCache.size >= CURSOR_CACHE_MAX) {
          const oldest = cursorCache.keys().next().value; // Map preserves insertion order
          if (oldest !== undefined) cursorCache.delete(oldest);
        }
        cursorCache.set(cursorCacheKey, next);
      }
      // Equal cursors keep the map: a new one rebuilt every message's ticks and
      // re-rendered the whole chat on every receipt.
      setParticipantCursors(prev => (sameCursors(prev, next) ? prev : next));
    };
    load();
    const off = infra.emitter.on(`participants_changed:${normalizedConversationId}`, () => {
      void load();
    });
    return () => {
      cancelled = true;
      off();
    };
  }, [normalizedConversationId, cursorCacheKey, infra]);

  // The unread-reaction indicator comes from useReactions, which asks the DB
  // for the whole CONVERSATION.
  //
  // It used to be derived here, by filtering `reactions` (already scoped to the
  // loaded window) against the ids of my messages in that same window. Both
  // halves stopped at the scroll position, so a reaction on an older message
  // produced no indicator at all — while the chats-list badge, which reads the
  // feed, showed it. Outside the conversation it was there; inside it was not,
  // and the only way to see it was to scroll back until the message nearly
  // entered the window, at which point you no longer needed to be told.

  // Load conversation and current user when conversation changes
  useEffect(() => {
    const loadData = async () => {
      if (!normalizedConversationId || !userId) {
        setIsLoading(false);
        return;
      }

      // No null-reset: the during-render re-seed already swapped to the new
      // conversation's list value (or null) — no stale-then-null flash. This
      // call reconciles against the DB (and covers ids not in the list).
      try {
        // Load conversation
        const conv = await getConversationById(normalizedConversationId);
        setConversation(prev => keepIfSameRow(prev, conv));

        // Set current user from auth context
        // The same user keeps its object: a new one re-rendered the whole chat.
        setCurrentUser(prev =>
          prev?.user_id === userId
            ? prev
            : ({ user_id: userId, username: "", display_name: "" } as User),
        );
      } catch (error) {
        throw new Error(`[useChatFlow] Error loading data: ${error}`);
      } finally {
        setIsLoading(false);
      }
    };

    loadData();
  }, [normalizedConversationId, userId, getConversationById]);

  // Subscribe to conversation.deleted events (for when other user blocks/deletes)
  const unsubscribeRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!normalizedConversationId || !infra) return;

    // Local-first: every change of this conversation's row (`conversation_meta_changed:<id>`,
    // emitted after the commit that made it) is read again and shown. It used to be read only
    // for a delete, so an accept that moved a DM from PENDING_ACCEPTANCE to ACTIVE left
    // "Waiting for … to accept" on screen until the chat was left and opened again (XR). Read through the WRITE connection: the read connection lags the commit
    // the emit follows.
    unsubscribeRef.current = infra.emitter.on(
      `conversation_meta_changed:${normalizedConversationId}`,
      () => {
        freshReader(infra.db)
          .get<Conversation & { deleted_at?: string | null }>(
            `SELECT * FROM conversations WHERE conversation_id = ?`,
            [normalizedConversationId],
          )
          .then(conv => {
            // A transient `!conv` (row not found) means the conversation is still SYNCING — a
            // freshly created group before its conversation.created lands, or a just-accepted
            // invite — NOT a delete; clearing state on it made the chat vanish (creator "in/out"
            // flash + "accepted invite but the group never appears"). A real delete soft-sets
            // deleted_at (the row is never hard-removed), and a deleted conversation renders as
            // missing (`getConversationById`'s rule).
            if (!conv) return;
            setConversation(prev => keepIfSameRow(prev, conv.deleted_at ? null : conv));
          })
          .catch(err => {
            logger.error("chat.conversation_reread_failed", err, {
              conversationId: normalizedConversationId,
            });
          });
      },
    );

    return () => {
      if (unsubscribeRef.current) {
        unsubscribeRef.current();
        unsubscribeRef.current = null;
      }
    };
  }, [normalizedConversationId, infra]);

  // Send message. Returns the resulting Message so callers (e.g.
  // useSendWithAttachments) can pick up the message_id for follow-up
  // operations like registering attachment metadata in the local-first
  // outbox. Returns undefined on the early-return paths (empty content,
  // no conversation/user) for backwards compatibility with callers that
  // ignore the return.
  const sendMessage = useCallback(
    async (
      content: string,
      type?: ContentType,
      metadata?: any,
      send?: { withoutLinkPreview?: boolean },
    ): Promise<Message | undefined> => {
      if (!normalizedConversationId || !currentUser) return undefined;

      const messageType = type || "TEXT";

      // For TEXT messages, require non-empty content
      if (messageType === "TEXT" && !content.trim()) return undefined;

      // Extract replyTo + attachments — both are TOP-LEVEL SendMessageOptions
      // fields, not metadata. attachments must reach the top level so sendMessage
      // embeds them into message.create (the wire transport that populates the
      // receiver's message_attachments table). Burying them under metadata was
      // why media used to render as just the "📷 Image" text label.
      const { replyTo, attachments, ...restMetadata } = metadata || {};

      try {
        return await sendOrchestratorMessage(content, {
          contentType: messageType,
          replyTo,
          attachments,
          metadata: Object.keys(restMetadata).length > 0 ? restMetadata : undefined,
          withoutLinkPreview: send?.withoutLinkPreview,
        });
      } catch (error) {
        throw new Error(`[useChatFlow] Error sending message: ${error}`);
      }
    },
    [normalizedConversationId, currentUser, sendOrchestratorMessage],
  );

  // Handle reaction
  const handleReaction = useCallback(
    async (message: Message, emoji: string) => {
      if (!message.message_id) return;
      try {
        await toggleReaction(message.message_id, emoji);
      } catch (error) {
        throw new Error(`[useChatFlow] Error toggling reaction: ${error}`);
      }
    },
    [toggleReaction],
  );

  // Pre-compute the set of OTHER participants' cursors (excluding self) so
  // each message's receiptStatus is an O(participants) check independent
  // of message count. Group "READ" = at-least-one-non-self-participant
  // has a cursor at or past the message's position; DM falls out of the
  // same rule since there's only one other participant.
  //
  // By POSITION (`created_seq`, migration 0067), never `sent_at`: a message
  // this device wrote offline carries an old `sent_at` but reaches the
  // conversation now, and must not show as read by a cursor that stood there
  // before it arrived.
  const otherCursorSeqs = useMemo(() => {
    const out: OtherMemberCursor[] = [];
    for (const [uid, cursor] of participantCursors) {
      if (uid === userId || cursor.seq == null) continue;
      out.push({ seq: cursor.seq, floor: cursor.floor });
    }
    return out;
  }, [participantCursors, userId]);

  // Merge messages with reactions and cursor-derived receipt status.
  // receiptStatus is "READ" iff at least one OTHER participant's cursor
  // covers this message's position. Otherwise "SENT". This is the single
  // state per outgoing message that drives MessageStatusIndicator color.
  // (`receipts: messageReceipts` from the legacy model is no longer
  // attached — the GROUP "Seen by" modal computes its own list from
  // `participantCursors` + `participants` directly.)
  // Reactions arrive bundled on each message (`rawReactions`) via the
  // enriched read in useMessages — no separate hook, no async cascade.
  // We group them here for the render shape MessageBubble expects.
  const messagesWithReactions = useMemo(() => {
    return messages.map((msg: DecryptedMessage) => {
      if (!msg.message_id) return msg;
      // A message the server has not placed yet cannot have been read.
      const position = msg.created_seq;
      const isRead = readByAnyMember(position, otherCursorSeqs);
      // Group raw reactions by emoji. Inline (vs. useReactions helper) so
      // this computation depends only on the bundled message data — keeps
      // the render tied to a single atomic state.
      const grouped = new Map<
        string,
        {
          emoji: string;
          count: number;
          users: string[];
          hasReacted: boolean;
          detailedUsers: { user_id: string; created_at: string }[];
        }
      >();
      const rawReactions = msg.rawReactions ?? [];
      for (const r of rawReactions) {
        const existing = grouped.get(r.emoji);
        if (existing) {
          existing.count++;
          existing.users.push(r.user_id);
          existing.detailedUsers.push({ user_id: r.user_id, created_at: r.created_at });
          if (r.user_id === userId) existing.hasReacted = true;
        } else {
          grouped.set(r.emoji, {
            emoji: r.emoji,
            count: 1,
            users: [r.user_id],
            hasReacted: r.user_id === userId,
            detailedUsers: [{ user_id: r.user_id, created_at: r.created_at }],
          });
        }
      }
      return {
        ...msg,
        reactions: Array.from(grouped.values()),
        // Forward the bundled reactor user rows through to MessageBubble.
        // MessageReactions reads from this map synchronously on first
        // render — no async SQL fetch, no "?" placeholder flash.
        reactionUsers: msg.reactionUsers ?? {},
        // Outbox state wins over read-cursor state. A row that hasn't
        // reached the server yet (PENDING / PARKED / FAILED) can't truthfully be
        // marked "READ" — that would be a phantom receipt. MessageBubble
        // renders SENDING as a clock, PARKED as a pause (tried and
        // waiting for the next start — never the same mark as a send on its
        // way) and FAILED as a red exclamation
        // (see MessageStatusIndicator), so the indicator flips
        // automatically when the outbox flusher updates client_status
        // and the reactive `messages_changed` emitter re-runs this memo.
        // A send the suspension holds draws its own state.
        receiptStatus: receiptStatusOf(msg.client_status, isRead, msg.send_hold),
      };
    });
  }, [messages, otherCursorSeqs, userId]);

  // Load more messages
  const loadMoreMessages = useCallback(async () => {
    if (hasMore && !messagesLoading) {
      try {
        await loadMoreOrchestrator();
      } catch (error) {
        throw new Error(`[useChatFlow] Error loading more messages: ${error}`);
      }
    }
  }, [hasMore, messagesLoading, loadMoreOrchestrator]);

  // Delete message
  const deleteMessage = useCallback(
    async (messageId: string) => {
      try {
        await deleteOrchestratorMessage(messageId);
      } catch (error) {
        throw new Error(`[useChatFlow] Error deleting message: ${error}`);
      }
    },
    [deleteOrchestratorMessage],
  );

  // Delete multiple messages (bulk delete)
  const deleteMultipleMessages = useCallback(
    async (messageIds: string[]) => {
      try {
        await deleteOrchestratorMessages(messageIds);
      } catch (error) {
        throw new Error(`[useChatFlow] Error deleting messages: ${error}`);
      }
    },
    [deleteOrchestratorMessages],
  );

  // Edit message
  const editMessage = useCallback(
    async (messageId: string, newContent: string) => {
      try {
        await editOrchestratorMessage(messageId, newContent);
      } catch (error) {
        throw new Error(`[useChatFlow] Error editing message: ${error}`);
      }
    },
    [editOrchestratorMessage],
  );

  // Add local optimistic message (for upload progress)
  const addLocalOptimisticMessage = useCallback(
    (content: string, type?: ContentType, metadata?: any) => {
      if (!normalizedConversationId || !currentUser) return null;
      if (!addLocalOptimisticMessageOrchestrator) return null;

      const messageType = type || "TEXT";
      return addLocalOptimisticMessageOrchestrator(content, {
        contentType: messageType,
        metadata,
      });
    },
    [normalizedConversationId, currentUser, addLocalOptimisticMessageOrchestrator],
  );

  // Update optimistic message (for updating attachment after upload)
  const updateOptimisticMessage = useCallback(
    (messageId: string, updates: { metadata?: Record<string, any> }) => {
      if (!updateOptimisticMessageOrchestrator) return;
      updateOptimisticMessageOrchestrator(messageId, updates);
    },
    [updateOptimisticMessageOrchestrator],
  );

  // Remove optimistic message (when replacing with real message)
  const removeOptimisticMessage = useCallback(
    (messageId: string) => {
      if (!removeOptimisticMessageOrchestrator) return;
      removeOptimisticMessageOrchestrator(messageId);
    },
    [removeOptimisticMessageOrchestrator],
  );

  // Refresh conversation data (for when returning from group profile)
  const refreshConversation = useCallback(async () => {
    if (!normalizedConversationId || !userId) return;
    try {
      const conv = await getConversationById(normalizedConversationId);
      setConversation(prev => keepIfSameRow(prev, conv));
    } catch (error) {
      throw new Error(`[useChatFlow] Error refreshing conversation: ${error}`);
    }
  }, [normalizedConversationId, userId, getConversationById]);

  return {
    conversation,
    messages: messagesWithReactions, // Return messages with reactions
    isLoading: isLoading || (messagesLoading && messages.length === 0),
    currentUser,
    sendMessage,
    addLocalOptimisticMessage,
    updateOptimisticMessage,
    removeOptimisticMessage,
    handleReaction,
    loadMoreMessages,
    loadNewer,
    showAroundMessage,
    showFromSeq,
    returnToLatest,
    hasMore,
    olderFillFailed,
    newerEdge,
    isLive,
    viewEpoch,
    windowFloorSeq,
    heldRanges,
    deleteMessage,
    deleteMultipleMessages,
    editMessage,
    sendAgain,
    markAsRead: markMessagesAsRead,
    refreshConversation,
    isTyping: false,
    typingUsers: [],
    // Conversation-wide, not window-scoped — see the note above.
    unreadReactions,
    unreadReactionCount: unreadReactions.length,
    markReactionsAsSeen,
  };
}
