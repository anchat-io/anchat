/**
 * useChatListFlow Hook
 * Manages chat list logic, state, and actions
 * Refactored from anchat-ios ChatList component
 */

import { useSummariesContext } from "@/contexts/SummariesContext";
import { useConversationsContext } from "@/contexts/ConversationsContext";
import type { ConversationSummary } from "@/presentation/hooks/useSummaries";
import { chatListOrder } from "@/shared/chatListOrder";
import { useMailboxCatchingUp } from "@/presentation/hooks/useMailboxCatchingUp";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { knownPeerName } from "@/shared/formatters/userDisplay";

interface UseChatListFlowOptions {
  userId?: string;
  showGroupChats?: boolean;
}

// The one ordering every list of conversations uses (notifications first, then
// newest activity, then the conversation's own final key) is
// `byActivityThenRecency` in `@/shared/chatListOrder`: one comparator for the
// orbs, the list and search, total so tied rows never trade places.
// While the mailbox catches up it is recency alone (`chatListOrder`): a
// history laid in row by row must not move chats up and down the unread tier.

interface UseChatListFlowReturn {
  // Data
  summaries: ConversationSummary[];
  groupConversations: ConversationSummary[];
  directConversations: ConversationSummary[];
  pinnedConversations: ConversationSummary[]; // Pinned conversations (shown as bubbles)
  mainListConversations: ConversationSummary[]; // Unified list (groups + directs, excluding pinned)
  loading: boolean;
  refreshing: boolean;

  // Search
  searchQuery: string;
  setSearchQuery: (query: string) => void;
  /**
   * The query the lists are filtered by — `searchQuery` once the debounce has
   * passed. Whatever describes the lists (no results, empty list) reads THIS,
   * so it never speaks about a query the lists have not applied yet.
   */
  appliedSearchQuery: string;

  // Actions
  handleChatPress: (item: ConversationSummary) => void;
  handleRefresh: () => Promise<void>;
  handleSilentRefresh: () => Promise<void>; // No loading UI
  handleDeleteChat: (conversationId: string) => Promise<void>;

  // Stats
  totalUnread: number;
  onlineCount: number;
}

export function useChatListFlow({ userId = "" }: UseChatListFlowOptions): UseChatListFlowReturn {
  const [searchQuery, setSearchQuery] = useState("");
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState("");
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // OPTIMIZATION: Debounce search query to reduce filter recalculation during typing
  useEffect(() => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
    }
    // Clearing applies at once: the delay spares a filter per keystroke, and a
    // cleared search has nothing to spare. Delayed, the list stayed filtered by
    // the old query for 300 ms after the search closed, and showed the
    // empty-list state in the meantime.
    if (searchQuery.trim() === "") {
      setDebouncedSearchQuery("");
      return;
    }

    debounceTimerRef.current = setTimeout(() => {
      setDebouncedSearchQuery(searchQuery);
    }, 300);

    return () => {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
      }
    };
  }, [searchQuery]);

  // OPTIMIZATION: Use shared context instead of creating new hook instance
  // This prevents duplicate subscriptions and queries across screens
  const { summaries, loading, refreshing, refresh, silentRefresh, totalUnread, onlineCount } =
    useSummariesContext();

  const order = chatListOrder(useMailboxCatchingUp());

  const { deleteConversation } = useConversationsContext();
  const router = useGuardedRouter();

  // Every change hands the list new summary objects: a load builds fresh rows and
  // a patch replaces its row (`useSummaries`, never mutated in place once set).
  // The rows' `React.memo` re-renders exactly the row that changed, so neither a
  // version counter nor a per-message row key is needed to "force" an update:
  // both were the workaround for the deleted dataCache stack, which mutated
  // summaries in place (Dec 2025), and the key remounted the row on every message.

  // Separate group conversations, direct conversations, and pinned items
  const { groupConversations, directConversations, pinnedConversations } = useMemo(() => {
    // Safety check: if summaries is undefined or not an array, return empty arrays
    if (!summaries || !Array.isArray(summaries)) {
      return {
        groupConversations: [],
        directConversations: [],
        pinnedConversations: [],
      };
    }

    const groups = summaries.filter(s => s.conversation.conversation_type === "GROUP");
    const directs = summaries.filter(s => s.conversation.conversation_type === "DIRECT");

    // Extract pinned conversations and sort with a 2-tier strategy:
    //   1. Pinned items with any notification (unread / mention / reaction)
    //      come first, so the user sees what needs attention.
    //   2. Already-read pinned items follow.
    // Within each tier, newest activity wins (last_message_at DESC). Once a
    // user opens a pinned chat and the unread count drops to zero, it
    // naturally falls behind any other still-unread pinned bubbles.
    const pinned = summaries
      .filter(s => s.isPinned)
      .slice()
      .sort(order);

    return {
      groupConversations: groups,
      directConversations: directs,
      pinnedConversations: pinned,
    };
  }, [summaries, order]);

  // Create unified main list (private groups + direct chats, EXCLUDING pinned items)
  // Same 2-tier sort as the pinned section: notifications first, recency second.
  const mainListConversations = useMemo(() => {
    // Safety check
    if (!summaries || !Array.isArray(summaries)) {
      return [];
    }

    // Include all groups (public + private) and direct chats, exclude pinned items
    return summaries
      .filter(s => {
        const isGroup = s.conversation.conversation_type === "GROUP";
        const isDirect = s.conversation.conversation_type === "DIRECT";
        return (isGroup || isDirect) && !s.isPinned;
      })
      .slice()
      .sort(order);
  }, [summaries, order]);

  // Filter the main list on the search query.
  //
  // SEARCHING WIDENS THE SET. `mainListConversations` excludes pinned chats by
  // construction, because in the default view they render above as orbs instead
  // of in the list. That split is about LAYOUT, and searching is not a layout
  // question — someone typing a name wants the conversation, and had no way to
  // know that pinning it removed it from search. So a query searches
  // every group and direct; an empty query returns the list that pairs with the
  // orb section, unchanged.
  const filteredMainList = useMemo(() => {
    const query = debouncedSearchQuery.toLowerCase().trim();
    if (!query) return mainListConversations;

    const matches = (s: ConversationSummary) => {
      const name =
        s.conversation.conversation_type === "GROUP"
          ? s.conversation.name || ""
          : (knownPeerName(s.otherUser) ?? "");
      const messagePreview = s.lastMessageDecrypted || s.lastMessage?.encrypted_content || "";
      return name.toLowerCase().includes(query) || messagePreview.toLowerCase().includes(query);
    };

    // Sorted by the same comparator as every other list, so a pinned result is
    // ranked by its activity rather than floated for being pinned.
    return (summaries ?? [])
      .filter(s => {
        const type = s.conversation.conversation_type;
        return (type === "GROUP" || type === "DIRECT") && matches(s);
      })
      .slice()
      .sort(order);
  }, [mainListConversations, summaries, debouncedSearchQuery, order]);

  // Filter direct conversations based on search query (for friends screen)
  const filteredDirectConversations = useMemo(() => {
    if (!directConversations || !Array.isArray(directConversations)) {
      return [];
    }

    let filtered = directConversations;

    if (debouncedSearchQuery.trim()) {
      const query = debouncedSearchQuery.toLowerCase().trim();
      filtered = filtered.filter(s => {
        const username = s.otherUser?.username || "";
        const displayName = s.otherUser?.display_name || "";
        const messagePreview = s.lastMessageDecrypted || s.lastMessage?.encrypted_content || "";

        return (
          username.toLowerCase().includes(query) ||
          displayName.toLowerCase().includes(query) ||
          messagePreview.toLowerCase().includes(query)
        );
      });
    }

    return filtered;
  }, [directConversations, debouncedSearchQuery]);

  // Navigate to chat screen
  const handleChatPress = useCallback(
    (item: ConversationSummary) => {
      router.push(`/chat/${item.conversation.conversation_id}`);
    },
    [router],
  );

  // Refresh summaries (with loading UI)
  const handleRefresh = useCallback(async () => {
    await refresh();
  }, [refresh]);

  // Silent refresh (no loading UI - for auto-refresh on focus)
  const handleSilentRefresh = useCallback(async () => {
    await silentRefresh();
  }, [silentRefresh]);

  // Delete conversation
  const handleDeleteChat = useCallback(
    async (conversationId: string) => {
      try {
        await deleteConversation(conversationId);
        await refresh(); // Refresh list after deletion
      } catch (error) {
        console.error("[useChatListFlow] Failed to delete conversation:", error);
        throw error;
      }
    },
    [deleteConversation, refresh],
  );

  return {
    // Data
    summaries,
    groupConversations,
    directConversations: filteredDirectConversations,
    pinnedConversations, // Pinned items to show as bubbles
    mainListConversations: filteredMainList, // Unified list for main scroll view (excluding pinned)
    loading,
    refreshing,

    // Search
    searchQuery,
    setSearchQuery,
    appliedSearchQuery: debouncedSearchQuery,

    // Actions
    handleChatPress,
    handleRefresh,
    handleSilentRefresh,
    handleDeleteChat,

    // Stats
    totalUnread,
    onlineCount,
  };
}
