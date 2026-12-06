/**
 * ChatListContainer Component
 * Container for rendering the chat list with FlatList
 * Refactored from anchat-ios ChatList component
 */

import React, { useMemo, useCallback } from "react";
import { View, FlatList, Keyboard, Platform, TouchableOpacity, Text } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTheme } from "@/ui/theme";
import { LoadingSpinner, PullToRefresh, SearchNoResults } from "@/ui";
import { LongPressChatRow } from "@/ui/LongPressChatRow";
import { ChatListItem } from "../ChatListItem";
import type { PeerTrustBadge } from "@/presentation/hooks/usePeerTrustBadges";
import { createStyles } from "./ChatListContainer.styles";
import type { ConversationSummary } from "@/presentation/hooks/useSummaries";
import { IconSymbol } from "@/ui/IconSymbol";

interface ChatListContainerProps {
  summaries: ConversationSummary[];
  loading: boolean;
  refreshing: boolean;
  onChatPress: (item: ConversationSummary) => void;
  onRefresh: () => Promise<void>;
  hideMessagePreview?: boolean;
  emptyStateText?: string;
  emptyStateIcon?: React.ReactNode;
  /** Muted line under the title (Chats-style empty state) */
  emptyStateSubtitle?: string;
  /** Optional CTA rendered under the empty state (e.g. "Find friends") */
  emptyStateAction?: { label: string; onPress: () => void };
  /**
   * The search the list is filtered by. When it matches nothing the list says
   * so, instead of the empty-list state that offers to start a first chat.
   */
  searchQuery?: string;
  showFriendStatus?: boolean;
  /**
   * Verification badges by peer user id. Only the friends list passes
   * these; the chats list leaves it undefined and draws nothing.
   */
  trustBadges?: ReadonlyMap<string, PeerTrustBadge>;
  /** Enable swipe actions */
  enableSwipeActions?: boolean;
  /** Handler for mute action */
  onMute?: (conversationId: string) => void;
  /** Handler for unmute action */
  onUnmute?: (conversationId: string) => void;
  /** Handler for block action */
  onBlock?: (otherUserId: string) => void;
  /** Handler for delete action */
  onDelete?: (conversationId: string) => void;
  /** Header component to render above the list */
  ListHeaderComponent?: React.ReactElement;
  /** Padding top for content (for floating headers) */
  contentPaddingTop?: number;
  /** The avatar tap (friends mode) */
  onAvatarPress?: (item: ConversationSummary) => void;
}

export default function ChatListContainer({
  summaries,
  loading,
  refreshing,
  onChatPress,
  onRefresh,
  hideMessagePreview = false,
  emptyStateText = "No chats yet",
  emptyStateIcon,
  emptyStateSubtitle,
  emptyStateAction,
  searchQuery = "",
  showFriendStatus = false,
  trustBadges,
  enableSwipeActions = false,
  onMute,
  onUnmute,
  onBlock,
  onDelete,
  ListHeaderComponent,
  contentPaddingTop,
  onAvatarPress,
}: ChatListContainerProps) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const styles = useMemo(() => createStyles(theme), [theme]);

  // Default icon if none provided (rendered inside the tinted circle).
  const defaultIcon = <IconSymbol name="message" size={34} color={theme.colors.primary} />;

  // Safety check for summaries
  const safeSummaries = summaries || [];

  // Render a single chat item, optionally wrapped with swipe actions
  // NOTE: This hook must be defined before early returns to satisfy Rules of Hooks
  const renderChatItem = useCallback(
    ({ item }: { item: ConversationSummary }) => {
      const conversationId = item.conversation.conversation_id || "";

      // If swipe actions are enabled, wrap with LongPressChatRow for the
      // long-press menu. Tap handling stays on the inner ChatListItem so the
      // PrivacyShield covers can intercept the first tap (tap-to-reveal)
      // before the chat opens — same pattern used by ChatsScreen.
      if (enableSwipeActions && onMute && onUnmute && onDelete) {
        return (
          <LongPressChatRow
            conversationId={conversationId}
            otherUserId={item.otherUser?.user_id}
            isMuted={item.isMuted || false}
            onMute={() => onMute(conversationId)}
            onUnmute={() => onUnmute(conversationId)}
            onBlock={() => item.otherUser?.user_id && onBlock?.(item.otherUser.user_id)}
            onDelete={() => onDelete(conversationId)}
            showBlockAction={!!onBlock && !!item.otherUser?.user_id}
            showPinAction={!showFriendStatus}
            // No onTap on purpose: ChatListItem.onPress owns row taps.
          >
            <ChatListItem
              item={item}
              onPress={onChatPress}
              hideMessagePreview={hideMessagePreview}
              showFriendStatus={showFriendStatus}
              trustBadge={
                item.otherUser?.user_id ? trustBadges?.get(item.otherUser.user_id) : undefined
              }
              onAvatarPress={onAvatarPress}
            />
          </LongPressChatRow>
        );
      }

      // Regular chat item with press handler
      return (
        <ChatListItem
          item={item}
          onPress={onChatPress}
          hideMessagePreview={hideMessagePreview}
          showFriendStatus={showFriendStatus}
          trustBadge={
            item.otherUser?.user_id ? trustBadges?.get(item.otherUser.user_id) : undefined
          }
          onAvatarPress={onAvatarPress}
        />
      );
    },
    [
      onChatPress,
      hideMessagePreview,
      showFriendStatus,
      trustBadges,
      enableSwipeActions,
      onMute,
      onUnmute,
      onBlock,
      onDelete,
      onAvatarPress,
    ],
  );

  // Show loading spinner on initial load
  if (loading && safeSummaries.length === 0) {
    return <LoadingSpinner message="Loading chats..." />;
  }

  const isEmpty = safeSummaries.length === 0 && !loading;
  // A header (e.g. the Sent Requests banner) is top content that must clear the
  // floating GlassHeader, so it needs the top padding even when there are no rows.
  const hasHeader = !!ListHeaderComponent;

  // The empty state renders as an absolutely-centered overlay (NOT inside the
  // FlatList's flex flow) so its position is ALWAYS the true screen center —
  // independent of whether a header banner (Sent Requests) is present. The banner
  // still renders normally in the FlatList header; `box-none` on the overlay lets
  // its touches through so the banner stays tappable.
  const emptyContent = (
    <>
      <View style={styles.emptyIconCircle}>{emptyStateIcon || defaultIcon}</View>
      <Text style={styles.emptyTitle}>{emptyStateText}</Text>
      {emptyStateSubtitle && <Text style={styles.emptySubtitle}>{emptyStateSubtitle}</Text>}
      {emptyStateAction && (
        <TouchableOpacity
          style={styles.emptyActionButton}
          onPress={emptyStateAction.onPress}
          activeOpacity={0.8}
        >
          <IconSymbol name="person.badge.plus" size={16} color={theme.colors.background} />
          <Text style={styles.emptyActionButtonText}>{emptyStateAction.label}</Text>
        </TouchableOpacity>
      )}
    </>
  );

  return (
    <View style={styles.container}>
      <PullToRefresh
        refreshing={refreshing}
        onRefresh={onRefresh}
        offsetTop={contentPaddingTop || 10}
      >
        <FlatList
          data={safeSummaries}
          keyExtractor={item => item.conversation.conversation_id || ""}
          renderItem={renderChatItem}
          ItemSeparatorComponent={() => (
            <View
              style={{
                height: 1,
                backgroundColor: "rgba(255, 255, 255, 0.18)",
                marginLeft: 80,
                marginRight: theme.spacing.md,
              }}
            />
          )}
          contentContainerStyle={[
            styles.listContent,
            // Top padding clears the floating GlassHeader for top content: rows OR a
            // ListHeaderComponent (Sent Requests banner). The empty block itself is
            // an absolute overlay (see below), so it doesn't rely on this padding.
            (!isEmpty || hasHeader) && contentPaddingTop ? { paddingTop: contentPaddingTop } : null,
            // ROWS → bottom padding to clear the tab bar.
            !isEmpty && Platform.OS === "android" ? { paddingBottom: 100 + insets.bottom } : null,
          ]}
          showsVerticalScrollIndicator={false}
          keyboardDismissMode="on-drag"
          keyboardShouldPersistTaps="handled"
          onScrollBeginDrag={Keyboard.dismiss}
          ListHeaderComponent={ListHeaderComponent}
        />
      </PullToRefresh>
      {/* Empty state as a true-screen-center overlay (see emptyContent above).
          box-none → the centered block is interactive but the rest passes touches
          through to the banner/list underneath. */}
      {isEmpty &&
        (searchQuery.trim() !== "" ? (
          <SearchNoResults query={searchQuery} topInset={contentPaddingTop ?? 0} />
        ) : (
          <View style={styles.emptyOverlay} pointerEvents="box-none">
            {emptyContent}
          </View>
        ))}
    </View>
  );
}
