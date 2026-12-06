/**
 * GroupChatsSection Component
 * Horizontal scrolling section for pinned conversations with Glass Orbs
 */

import React, { useMemo, useCallback, useRef, useEffect } from "react";
// ActionSheetIOS is an IMPERATIVE API called inside an
// `if (Platform.OS === "ios")` branch that
// has an explicit Android path in its `else`, not an iOS-only COMPONENT rendered
// unconditionally. The rule targets the latter and cannot see the guard. Splitting
// this file into .ios/.android would duplicate the whole component for one action
// sheet — worse, not better.
// eslint-disable-next-line react-native/split-platform-components
import { View, ScrollView, ActionSheetIOS, Platform } from "react-native";
import { showAlert } from "@/shared/alert";
import { fireHaptic } from "@/ui/motion";
import { useTheme } from "@/ui/theme";
import { GlassOrb } from "../GlassOrb";
import { createStyles } from "./GroupChatsSection.styles";
import type { ConversationSummary } from "@/presentation/hooks";
import { useAuthUser } from "@/shared/hooks";
import { useSubscription, getTierColor } from "@/features/subscription";
import { peerDisplayName } from "@/shared/formatters/userDisplay";
import { resolveUserAvatarInfo } from "@/shared/avatarContext";

interface GroupChatsSectionProps {
  groupChats: ConversationSummary[];
  onGroupPress: (item: ConversationSummary) => void;
  onMute?: (conversationId: string) => void;
  onUnmute?: (conversationId: string) => void;
  onPin?: (conversationId: string) => void;
  onUnpin?: (conversationId: string) => void;
  onDelete?: (conversationId: string) => void;
  /**
   * Present only while folders are usable. A pinned chat shows ONLY
   * as an orb, never as a list row, so without this entry a pinned chat could
   * never be filed — the user would have to unpin it first.
   */
  onMoveToFolder?: (conversationId: string) => void;
  /**
   * Takes it out of every folder. Offered per orb, gated on folderedIds —
   * unlike the chat rows, one section renders orbs that may or may not be
   * filed, so the decision cannot be made by omitting the handler.
   */
  onRemoveFromFolder?: (conversationId: string) => void;
  /** Conversations that are in some folder. Required alongside onRemoveFromFolder. */
  folderedIds?: Set<string>;
  /** Space above the orbs. Owned by the caller — see the container style. */
  topSpacing: number;
  /**
   * Conversations pinned in the view being LOOKED AT. Set only where that is
   * not the global pin (inside a folder); omitted, the orb falls back
   * to the conversation's own flag, which is what All means by pinned.
   */
  viewPinned?: Set<string>;
}

// Helper to extract avatar encryption key for DMs (custom user avatars).
// Group avatars are now plaintext IPFS bytes — no key.
function useEncryptionKey(group: ConversationSummary) {
  return useMemo(() => {
    const isGroup = group.conversation.conversation_type === "GROUP";
    if (isGroup) {
      return { encryptionKey: undefined, isUserAvatar: false };
    }
    if (!group.otherUser) return { encryptionKey: undefined, isUserAvatar: false };
    // The canonical `users.avatar_encryption_key` column is the only place the key lives.
    const info = resolveUserAvatarInfo(group.otherUser);
    return { encryptionKey: info.encryptionKey, isUserAvatar: info.isCustom };
  }, [group.conversation.conversation_type, group.otherUser]);
}

// Long press handler hook
function useLongPressHandler(
  group: ConversationSummary,
  onMute?: (id: string) => void,
  onUnmute?: (id: string) => void,
  onPin?: (id: string) => void,
  onUnpin?: (id: string) => void,
  onDelete?: (id: string) => void,
  onMoveToFolder?: (id: string) => void,
  onRemoveFromFolder?: (id: string) => void,
  folderedIds?: Set<string>,
  viewPinned?: Set<string>,
) {
  const conversationId = group.conversation.conversation_id || "";

  const canUnfile = !!onRemoveFromFolder && !!folderedIds?.has(conversationId);

  return useCallback(() => {
    fireHaptic("light");

    const muteLabel = group.isMuted ? "Unmute" : "Mute";
    const isPinned = viewPinned ? viewPinned.has(conversationId) : !!group.isPinned;
    const pinLabel = isPinned ? "Unpin" : "Pin";

    if (Platform.OS === "ios") {
      const options: string[] = [pinLabel, muteLabel];
      // `cond ? a() : b()` as a STATEMENT discards its value and reads as an
      // expression that was meant to produce one. Same two calls, said as the
      // branch it is.
      const actions: (() => void)[] = [
        () => {
          if (isPinned) onUnpin?.(conversationId);
          else onPin?.(conversationId);
        },
        () => {
          if (group.isMuted) onUnmute?.(conversationId);
          else onMute?.(conversationId);
        },
      ];
      if (onMoveToFolder) {
        options.push("Move to folder");
        actions.push(() => onMoveToFolder(conversationId));
      }
      if (canUnfile) {
        options.push("Remove from folder");
        actions.push(() => onRemoveFromFolder?.(conversationId));
      }
      options.push("Delete", "Cancel");
      actions.push(() => onDelete?.(conversationId));
      const destructiveIndex = options.length - 2;

      ActionSheetIOS.showActionSheetWithOptions(
        { options, destructiveButtonIndex: destructiveIndex },
        buttonIndex => {
          if (buttonIndex < actions.length) actions[buttonIndex]();
        },
      );
    } else {
      const buttons = [];
      buttons.push({
        text: pinLabel,
        onPress: () => (isPinned ? onUnpin?.(conversationId) : onPin?.(conversationId)),
      });
      buttons.push({
        text: muteLabel,
        onPress: () => (group.isMuted ? onUnmute?.(conversationId) : onMute?.(conversationId)),
      });
      if (onMoveToFolder) {
        buttons.push({ text: "Move to folder", onPress: () => onMoveToFolder(conversationId) });
      }
      if (canUnfile) {
        buttons.push({
          text: "Remove from folder",
          onPress: () => onRemoveFromFolder?.(conversationId),
        });
      }
      buttons.push({
        text: "Delete",
        onPress: () => onDelete?.(conversationId),
        style: "destructive" as const,
      });
      buttons.push({ text: "Cancel", style: "cancel" as const });
      showAlert("", undefined, buttons);
    }
  }, [
    group.isMuted,
    group.isPinned,
    viewPinned,
    conversationId,
    onMute,
    onUnmute,
    onPin,
    onUnpin,
    onDelete,
    onMoveToFolder,
    onRemoveFromFolder,
    canUnfile,
  ]);
}

// Glass Orb Item wrapper
function GlassOrbItem({
  group,
  onPress,
  onMute,
  onUnmute,
  onPin,
  onUnpin,
  onDelete,
  onMoveToFolder,
  onRemoveFromFolder,
  folderedIds,
  viewPinned,
  userId,
}: {
  group: ConversationSummary;
  onPress: () => void;
  onMute?: (id: string) => void;
  onUnmute?: (id: string) => void;
  onPin?: (id: string) => void;
  onUnpin?: (id: string) => void;
  onDelete?: (id: string) => void;
  onMoveToFolder?: (id: string) => void;
  onRemoveFromFolder?: (id: string) => void;
  folderedIds?: Set<string>;
  viewPinned?: Set<string>;
  userId?: string;
}) {
  const isGroup = group.conversation.conversation_type === "GROUP";
  const name = isGroup ? group.conversation.name || "Group" : peerDisplayName(group.otherUser);
  const avatarUrl = isGroup ? group.conversation.avatar_url : group.otherUser?.profile_picture_url;

  const { encryptionKey, isUserAvatar } = useEncryptionKey(group);
  const handleLongPress = useLongPressHandler(
    group,
    onMute,
    onUnmute,
    onPin,
    onUnpin,
    onDelete,
    onMoveToFolder,
    onRemoveFromFolder,
    folderedIds,
    viewPinned,
  );

  // Tier badge — DM only (mirrors ChatListItem).
  const { tier: otherTier } = useSubscription(isGroup ? undefined : group.otherUser?.user_id);
  const badgeColor = isGroup ? null : getTierColor(otherTier);

  // Public indicator — groups only.
  const isPublic = isGroup && Number(group.conversation.is_public) === 1;

  return (
    <GlassOrb
      avatarUrl={avatarUrl}
      name={name}
      userId={isGroup ? userId : group.otherUser?.user_id}
      // Group avatars are plaintext now, so no conversationId/encryptionKey is
      // needed; UserAvatar will fall through to the unencrypted IPFS path.
      unreadCount={group.unreadCount || 0}
      unreadReactionCount={group.unreadReactionCount || 0}
      unreadMentionCount={group.unreadMentionCount || 0}
      isGroup={isGroup}
      isMuted={group.isMuted}
      badgeColor={badgeColor}
      isPublic={isPublic}
      onPress={onPress}
      onLongPress={handleLongPress}
      encryptionKey={encryptionKey}
      isUserAvatar={isUserAvatar}
    />
  );
}

export default function GroupChatsSection({
  groupChats,
  onGroupPress,
  onMute,
  onUnmute,
  onPin,
  onUnpin,
  onDelete,
  onMoveToFolder,
  onRemoveFromFolder,
  folderedIds,
  topSpacing,
  viewPinned,
}: GroupChatsSectionProps) {
  const { theme } = useTheme();
  const { userId } = useAuthUser();
  const styles = createStyles(theme);
  const scrollRef = useRef<ScrollView>(null);

  /**
   * The set of pinned chats currently carrying a notification. Compared as a
   * STRING of ids, not a count: two arriving while one is read leaves the count
   * unchanged, and that is exactly the moment the user needs to be shown.
   */
  const notifyingKey = groupChats
    .filter(
      g =>
        (g.unreadCount || 0) > 0 ||
        (g.unreadMentionCount || 0) > 0 ||
        (g.unreadReactionCount || 0) > 0,
    )
    .map(g => g.conversation.conversation_id)
    .join(",");
  const prevNotifyingRef = useRef(notifyingKey);

  useEffect(() => {
    const prev = prevNotifyingRef.current;
    prevNotifyingRef.current = notifyingKey;

    // Only when a notification ARRIVES on a chat that did not have one. The
    // list is already sorted with notifying chats first, so the new one is at
    // the far left — and an untouched scroll position is precisely what hides
    // it.
    //
    // Deliberately NOT on every render: yanking the scroll back while someone
    // is dragging through their pinned chats would be the app fighting them.
    // Nothing to scroll to when the set only SHRANK (a chat was read), so that
    // case is left alone too.
    const prevIds = new Set(prev ? prev.split(",") : []);
    const gained = notifyingKey.split(",").some(id => id && !prevIds.has(id));
    if (gained) {
      scrollRef.current?.scrollTo({ x: 0, animated: true });
    }
  }, [notifyingKey]);

  if (groupChats.length === 0) {
    return null;
  }

  return (
    <View style={[styles.container, { paddingTop: topSpacing }]}>
      {/* Scrollable Glass Orbs */}
      <ScrollView
        ref={scrollRef}
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.scrollContent}
        style={styles.scrollViewContainer}
      >
        {groupChats.map(group => (
          <GlassOrbItem
            // The conversation alone: a new message or unread count is a new
            // summary object, which re-renders the orb; keyed by them, it remounted.
            key={group.conversation.conversation_id}
            group={group}
            onPress={() => onGroupPress(group)}
            onMute={onMute}
            onUnmute={onUnmute}
            onPin={onPin}
            onUnpin={onUnpin}
            onDelete={onDelete}
            onMoveToFolder={onMoveToFolder}
            onRemoveFromFolder={onRemoveFromFolder}
            folderedIds={folderedIds}
            viewPinned={viewPinned}
            userId={userId || undefined}
          />
        ))}
      </ScrollView>
    </View>
  );
}
