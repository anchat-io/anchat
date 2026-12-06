/**
 * LongPressChatRow Component
 * Wraps chat list items with long-press context menu
 * Shows ActionSheet with: Mute/Unmute, Block, Delete
 */

import React, { useCallback, useRef } from "react";
// ActionSheetIOS is an IMPERATIVE API called inside an
// `if (Platform.OS === "ios")` branch that
// has an explicit Android path in its `else`, not an iOS-only COMPONENT rendered
// unconditionally. The rule targets the latter and cannot see the guard. Splitting
// this file into .ios/.android would duplicate the whole component for one action
// sheet — worse, not better.
// eslint-disable-next-line react-native/split-platform-components
import { View, ActionSheetIOS, Platform } from "react-native";
import { showAlert } from "@/shared/alert";
import {
  LongPressGestureHandler,
  State,
  TapGestureHandler,
  LongPressGestureHandlerStateChangeEvent,
  TapGestureHandlerStateChangeEvent,
} from "react-native-gesture-handler";
import { fireHaptic } from "@/ui/motion";

interface LongPressChatRowProps {
  /** Child content (typically ChatListItem) */
  children: React.ReactNode;
  /** Conversation ID for mute actions */
  conversationId: string;
  /** Other user's ID for block actions (optional for groups) */
  otherUserId?: string;
  /** Whether the conversation is currently muted */
  isMuted: boolean;
  /** Whether the conversation is pinned */
  isPinned?: boolean;
  /** Handler for mute action */
  onMute: () => void;
  /** Handler for unmute action */
  onUnmute: () => void;
  /** Handler for block action */
  onBlock: () => void;
  /** Handler for delete action */
  onDelete: () => void;
  /** Handler for pin action */
  onPin?: () => void;
  /** Handler for unpin action */
  onUnpin?: () => void;
  /** Whether to show block action (false for groups) */
  showBlockAction?: boolean;
  /** Whether to show pin action */
  showPinAction?: boolean;
  /** Handler for filing the conversation into a folder */
  onMoveToFolder?: () => void;
  /** Takes it out of every folder. Absent when it is not in one. */
  onRemoveFromFolder?: () => void;
  /** Handler for tap (navigate to chat) */
  onTap?: () => void;
}

export function LongPressChatRow({
  children,
  isMuted,
  isPinned = false,
  onMute,
  onUnmute,
  onBlock,
  onDelete,
  onPin,
  onUnpin,
  showBlockAction = true,
  showPinAction = true,
  onMoveToFolder,
  onRemoveFromFolder,
  onTap,
}: LongPressChatRowProps) {
  const longPressRef = useRef(null);
  const tapRef = useRef(null);

  const showActionSheet = useCallback(() => {
    const muteLabel = isMuted ? "Unmute" : "Mute";
    const pinLabel = isPinned ? "Unpin" : "Pin";

    if (Platform.OS === "ios") {
      // Regular chats/groups: Pin (optional), Mute, Block (if applicable), Delete
      const options: string[] = [];
      if (showPinAction) options.push(pinLabel);
      options.push(muteLabel);
      if (showBlockAction) {
        options.push("Block");
      }
      if (onMoveToFolder) options.push("Move to folder");
      if (onRemoveFromFolder) options.push("Remove from folder");
      options.push("Delete", "Cancel");
      const destructiveIndex = options.length - 2;

      const actions: (() => void)[] = [];
      if (showPinAction) actions.push(() => (isPinned ? onUnpin?.() : onPin?.()));
      actions.push(() => (isMuted ? onUnmute() : onMute()));
      if (showBlockAction) actions.push(onBlock);
      if (onMoveToFolder) actions.push(onMoveToFolder);
      if (onRemoveFromFolder) actions.push(onRemoveFromFolder);
      actions.push(onDelete);

      ActionSheetIOS.showActionSheetWithOptions(
        {
          options,
          destructiveButtonIndex: destructiveIndex,
        },
        buttonIndex => {
          if (buttonIndex < actions.length) {
            actions[buttonIndex]();
          }
        },
      );
    } else {
      // Android
      const buttons = [];
      if (showPinAction)
        buttons.push({ text: pinLabel, onPress: () => (isPinned ? onUnpin?.() : onPin?.()) });
      buttons.push({ text: muteLabel, onPress: () => (isMuted ? onUnmute() : onMute()) });
      if (showBlockAction) {
        buttons.push({ text: "Block", onPress: onBlock });
      }
      if (onMoveToFolder) buttons.push({ text: "Move to folder", onPress: onMoveToFolder });
      if (onRemoveFromFolder)
        buttons.push({ text: "Remove from folder", onPress: onRemoveFromFolder });
      buttons.push({ text: "Delete", onPress: onDelete, style: "destructive" as const });
      buttons.push({ text: "Cancel", style: "cancel" as const });
      showAlert("", undefined, buttons);
    }
  }, [
    isMuted,
    isPinned,
    onMute,
    onUnmute,
    onPin,
    onUnpin,
    onBlock,
    onDelete,
    showBlockAction,
    showPinAction,
    onMoveToFolder,
    onRemoveFromFolder,
  ]);

  const onLongPressStateChange = useCallback(
    (event: LongPressGestureHandlerStateChangeEvent) => {
      if (event.nativeEvent.state === State.ACTIVE) {
        // The long press committed: the menu opens with its haptic role.
        fireHaptic("light");
        showActionSheet();
      }
    },
    [showActionSheet],
  );

  const onTapStateChange = useCallback(
    (event: TapGestureHandlerStateChangeEvent) => {
      if (event.nativeEvent.state === State.END) {
        onTap?.();
      }
    },
    [onTap],
  );

  // Long-press always uses the RNGH gesture handler (so it doesn't fight with
  // child Pressables for the long-press recognizer). Taps are handled
  // DIFFERENTLY based on whether descendant components want them:
  //
  //   - If `onTap` is provided, RNGH's TapGestureHandler claims taps and
  //     fires onTap. This is fine for rows whose descendants don't have
  //     their own onPress handlers.
  //
  //   - If `onTap` is omitted, taps fall through to descendant Pressables.
  //     The container does NOT use pointerEvents="box-only" — that would
  //     block descendants entirely. The LongPressGestureHandler still
  //     detects long-presses (>=500ms) without interfering with quick taps.
  //
  //   This second mode is required when the inner ChatListItem owns the row
  //   tap (e.g. so PrivacyShield covers can intercept and animate a reveal
  //   before the chat opens — the same pattern used by GlassOrb/pinned).
  if (onTap) {
    return (
      <LongPressGestureHandler
        ref={longPressRef}
        onHandlerStateChange={onLongPressStateChange}
        minDurationMs={500}
      >
        <TapGestureHandler
          ref={tapRef}
          onHandlerStateChange={onTapStateChange}
          waitFor={longPressRef}
        >
          <View>{children}</View>
        </TapGestureHandler>
      </LongPressGestureHandler>
    );
  }

  return (
    <LongPressGestureHandler onHandlerStateChange={onLongPressStateChange} minDurationMs={500}>
      <View>{children}</View>
    </LongPressGestureHandler>
  );
}
