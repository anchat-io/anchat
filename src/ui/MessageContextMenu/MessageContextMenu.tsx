import { ActionMenuSection } from "@/ui/ActionMenuSection";
import { ModalScrim } from "@/ui/ModalScrim";
import { ReactionPicker } from "@/ui/ReactionPicker";
import { copyWithFriendlyFilename } from "@/shared/mediaFilename";
import { saveMediaToPhotos } from "@/shared/saveToPhotos";
import * as Sharing from "expo-sharing";
import React, { useEffect } from "react";
import { BackHandler, Pressable, ScrollView, StyleSheet, View, Platform } from "react-native";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { fireHaptic, reducedFade, springFor, timingFor, useReducedMotion } from "@/ui/motion";
import { motion } from "@/ui/theme/motion";
import { PrivateTextInput } from "@/ui/PrivateTextInput";
import { LockAwareModal } from "@/ui/LockAwareModal";
import { LockAwarePortal } from "@/ui/LockAwarePortal";
import { showAlert } from "@/shared/alert";
import { styles } from "./MessageContextMenu.styles";
import { useLockSuppressed } from "@/shared/hooks/useLockSuppressed";
import { useKeyboardState } from "react-native-keyboard-controller";
import { isLiquidGlassAvailable } from "expo-glass-effect";

/** The scale the menu springs open from (the round-3 tray opens from 0.6; the whole menu, less). */
const MENU_OPEN_FROM = 0.85;

interface MessageContextMenuProps {
  visible: boolean;
  onClose: () => void;
  onSelectEmoji: (emoji: string) => void;
  onCopy: () => void;
  onDelete: () => void;
  onEdit?: () => void;
  onSeenBy?: () => void;
  onSelect?: () => void; // Select action for multi-select mode
  onReply?: () => void; // Reply action to reply to a message
  onPin?: () => void; // Pin this message for everyone
  onUnpin?: () => void; // Unpin this message
  showPin?: boolean; // Caller may pin + message not already pinned
  showUnpin?: boolean; // Caller may pin + message already pinned
  messagePosition?: { x: number; y: number; width: number; height: number };
  isFromUser: boolean;
  canDelete?: boolean; // Whether user can delete this message (based on permissions)
  canEdit?: boolean; // Whether editing is allowed (own message, within 24h, text only)
  colorScheme?: "light" | "dark";
  messageText?: string;
  messageImageUri?: string;
  isAttachment?: boolean;
  onSaveSuccess?: () => void; // Callback when save to photos succeeds (to show "Done" indicator)
}

export function MessageContextMenu({
  visible,
  onClose,
  onSelectEmoji,
  onCopy,
  onDelete,
  onEdit,
  onSeenBy,
  onSelect,
  onReply,
  onPin,
  onUnpin,
  showPin = false,
  showUnpin = false,
  isFromUser,
  canDelete,
  canEdit = false,
  colorScheme = "dark",
  messageText,
  messageImageUri,
  isAttachment = false,
  onSaveSuccess,
}: MessageContextMenuProps) {
  const suppressWhile = useLockSuppressed();
  // If canDelete not provided, fall back to isFromUser (backward compatibility)
  const showDelete = canDelete ?? isFromUser;

  // Check if there's actual text content (not just placeholder) for copy functionality
  const defaultPlaceholders = ["📷 Image", "🎤 Voice memo", "📹 Video", "[File:", "📎"];
  const hasCaption =
    messageText && !defaultPlaceholders.some(placeholder => messageText.includes(placeholder));
  // The keyboard stays up under the menu (it is not dismissed on open), and it
  // is drawn over the menu on both platforms: over the Portal on Android (the
  // IME is its own window above the app's) and over the Modal on iOS. Its
  // height, read from the library's GLOBAL state (correct in any window, the
  // reason ExpandedComposer reads it the same way), pads the scroll content so
  // the centred menu sits in the space above the keyboard and scrolls when it
  // does not fit. Zero while the keyboard is down: nothing moves.
  const keyboardHeight = useKeyboardState(s => s.height);
  // I-2: the menu opens from the bubble with a spring, on both
  // platforms, on reanimated (the UI thread); the scrim fades with it. Under
  // reduced motion nothing scales: the menu and its scrim only fade.
  const reduced = useReducedMotion();
  const scale = useSharedValue(MENU_OPEN_FROM);
  const fade = useSharedValue(0);
  const hasLiquidGlass = isLiquidGlassAvailable();

  useEffect(() => {
    if (visible) {
      // The keyboard is NOT dismissed here. Long-pressing a
      // message to reply or react is not a reason to put the keyboard away:
      // the composer keeps its focus while the menu shows, and Reply goes on
      // typing into it. The menu's content is padded by the keyboard's height
      // instead (below), so its actions stay above the keyboard.
      if (reduced) {
        scale.value = 1;
        fade.value = withTiming(1, reducedFade());
      } else {
        scale.value = withSpring(1, springFor(motion.spring.press));
        fade.value = withTiming(1, timingFor(false, motion.duration.normal));
      }
    } else {
      scale.value = MENU_OPEN_FROM;
      fade.value = 0;
    }
  }, [visible, reduced, scale, fade]);

  // Under Liquid Glass the menu itself never fades, only its scrim does: UIKit
  // skips a glass effect set up while its view is nearly transparent and never
  // sets it up again, so a menu fading in from 0 drew its glass panels on some
  // opens and not on others. There it opens by the spring alone (under reduced
  // motion, at once). Without glass nothing is skipped, and it fades as before.
  const menuFades = !hasLiquidGlass;
  const menuStyle = useAnimatedStyle(() => ({
    opacity: menuFades ? fade.value : 1,
    transform: [{ scale: scale.value }],
  }));

  // Android Portal route doesn't auto-handle the hardware back button (Modal does).
  // Wire it manually so back closes the context menu.
  useEffect(() => {
    if (!visible || Platform.OS !== "android") return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      onClose();
      return true;
    });
    return () => sub.remove();
  }, [visible, onClose]);

  const handleSelectEmoji = (emoji: string) => {
    // The pick's haptic fires on the emoji's press (ReactionPicker); it lands on
    // the bubble's reactions, which burst there (MessageReactions).
    onSelectEmoji(emoji);
    onClose();
  };

  const handleCopy = () => {
    onCopy();
    onClose();
  };

  const handleDelete = () => {
    onDelete();
    onClose();
  };

  const handleEdit = () => {
    onEdit?.();
    onClose();
  };

  const handleSeenBy = () => {
    onSeenBy?.();
    onClose();
  };

  const handleSelect = () => {
    onSelect?.();
    onClose();
  };

  const handleReply = () => {
    onReply?.();
    onClose();
  };

  const handlePin = () => {
    onPin?.();
    onClose();
  };

  const handleUnpin = () => {
    onUnpin?.();
    onClose();
  };

  const handleSaveToPhotos = async () => {
    if (!messageImageUri) {
      showAlert("Error", "No media to save");
      return;
    }

    const isVideoFile = /\.(mp4|mov|m4v|avi|webm)$/i.test(messageImageUri);
    // Permission, the gallery write, and every failure message live in
    // saveMediaToPhotos. Only success is this menu's business — and on failure
    // the menu stays open, so the user can retry without reopening it.
    if (!(await saveMediaToPhotos(messageImageUri, isVideoFile))) return;

    fireHaptic("success");
    onSaveSuccess?.();
    onClose();
  };

  const handleShare = async () => {
    if (!messageImageUri) {
      showAlert("Error", "No media to share");
      return;
    }

    try {
      // Check if sharing is available
      const isAvailable = await Sharing.isAvailableAsync();
      if (!isAvailable) {
        showAlert("Error", "Sharing is not available on this device");
        return;
      }

      // Detect video and copy with friendly filename
      const isVideoFile = /\.(mp4|mov|m4v|avi|webm)$/i.test(messageImageUri);
      const copy = await copyWithFriendlyFilename(messageImageUri, isVideoFile);

      // Share the media with friendly filename: this share's own copy, ended
      // when the sheet returns.
      try {
        // The share sheet hands the screen over: not a return to lock.
        await suppressWhile(() =>
          Sharing.shareAsync(copy.uri, {
            mimeType: isVideoFile ? "video/mp4" : "image/jpeg",
            dialogTitle: isVideoFile ? "Share Video" : "Share Image",
          }),
        );
      } finally {
        await copy.discard();
      }

      onClose();
    } catch (error) {
      console.error("[MessageContextMenu] Error sharing media:", error);
      showAlert("Error", "Failed to share media");
    }
  };

  // Android: render via Portal (escapes the Modal Dialog window, which has known native
  // touch-dispatch bug where selection handles fail when EditText grows beyond ancestor
  // bounds — see facebook/react-native#37181). Portal renders into the app's root window
  // (full screen, unbounded) so handles work regardless of message length.
  // iOS: keep Modal — TextInput selection works fine inside iOS Modal.
  if (!visible) return null;

  const Wrapper = Platform.OS === "android" ? LockAwarePortal : LockAwareModal;
  const wrapperProps =
    Platform.OS === "android"
      ? {}
      : {
          visible: true,
          transparent: true,
          animationType: "none" as const,
          onRequestClose: onClose,
          statusBarTranslucent: true,
          hardwareAccelerated: true,
        };

  return (
    <Wrapper {...(wrapperProps as any)}>
      <View style={Platform.OS === "android" ? StyleSheet.absoluteFill : { flex: 1 }}>
        {/* Blur / dim backdrop — always visible behind scrollable content.
            Shared ModalScrim so the "who reacted" popup can render the exact
            same obscured backdrop (single source of truth, no drift). */}
        <ModalScrim fade={fade} colorScheme={colorScheme} />

        {/* Outer ScrollView so a tall menu can be scrolled. Pressable inside acts as the
            backdrop-close target. menuContainer has no responder claim so its empty 320-wide
            areas fall through to Pressable's onPress. Children (ReactionPicker, bubble Text,
            ActionMenuSection buttons) claim their own touches naturally. Android selection
            now happens in a separate full-screen SelectTextModal, so ScrollView's vertical
            pan no longer competes with selection-handle drag. */}
        <ScrollView
          style={StyleSheet.absoluteFill}
          contentContainerStyle={{ flexGrow: 1, paddingBottom: keyboardHeight }}
          keyboardShouldPersistTaps="always"
          showsVerticalScrollIndicator={false}
        >
          <Pressable
            onPress={onClose}
            style={{
              flexGrow: 1,
              justifyContent: "center",
              alignItems: "center",
              paddingVertical: 60,
            }}
          >
            <Animated.View style={[styles.menuContainer, menuStyle]}>
              {/* Reaction Picker */}
              <ReactionPicker
                onSelectEmoji={handleSelectEmoji}
                colorScheme={colorScheme}
                style={styles.reactionPicker}
              />

              {/* Selectable bubble preview — uses a read-only multiline TextInput so iOS
              renders a native UITextView with full selection handles (the two blue bars)
              and Copy/Look Up/Quote menu. Plain `Text selectable` alone only shows Copy. */}
              {!isAttachment && hasCaption && messageText && (
                <View
                  style={[
                    styles.messagePreviewWrapper,
                    isFromUser ? styles.userMessagePreview : styles.otherMessagePreview,
                  ]}
                >
                  <View
                    style={[
                      styles.messagePreview,
                      {
                        backgroundColor: isFromUser
                          ? "rgba(59, 130, 246, 0.95)"
                          : "rgba(50, 50, 55, 0.98)",
                      },
                    ]}
                  >
                    {Platform.OS === "ios" ? (
                      // iOS: read-only TextInput renders as native UITextView with full selection
                      // handles. maxHeight + scrollEnabled lets long messages scroll inside the
                      // bubble preview (iOS doesn't have the Android handle/scroll conflict).
                      <PrivateTextInput
                        value={messageText}
                        editable={false}
                        multiline
                        scrollEnabled
                        selectionColor="rgba(255,255,255,0.35)"
                        style={[
                          styles.messagePreviewText,
                          {
                            color: "#fff",
                            maxHeight: 260,
                            padding: 0,
                          },
                        ]}
                      />
                    ) : (
                      // Android: editable TextInput as native EditText. Selection works in-place
                      // for the visible portion (maxHeight: 260 + scrollEnabled). For partial
                      // selection in very long messages the handle drag conflicts with the
                      // EditText's internal scroll — user can fall back to the Copy button
                      // which copies the whole message.
                      <PrivateTextInput
                        value={messageText}
                        multiline
                        scrollEnabled
                        showSoftInputOnFocus={false}
                        caretHidden
                        onChangeText={() => {}}
                        selectionColor="rgba(255,255,255,0.35)"
                        style={[
                          styles.messagePreviewText,
                          {
                            color: "#fff",
                            maxHeight: 260,
                            padding: 0,
                          },
                        ]}
                      />
                    )}
                  </View>
                </View>
              )}

              {/* Action Menu - Always show so reply/select work for all message types */}
              <ActionMenuSection
                onCopy={handleCopy}
                onDelete={handleDelete}
                onSave={handleSaveToPhotos}
                onShare={handleShare}
                onEdit={handleEdit}
                onSeenBy={handleSeenBy}
                onSelect={handleSelect}
                onReply={handleReply}
                onPin={handlePin}
                onUnpin={handleUnpin}
                showPin={showPin}
                showUnpin={showUnpin}
                colorScheme={colorScheme}
                style={styles.actionMenu}
                showDelete={showDelete}
                showEdit={canEdit && isFromUser && !isAttachment}
                showSeenBy={isFromUser && !!onSeenBy}
                // Gated on showDelete, not just on the handler existing. Multi-
                // select mode has exactly one action — bulk delete
                // (SelectionActionBar renders Cancel / count / Delete and
                // nothing else) — so offering Select on a message the user is
                // not allowed to delete leads into a mode where the only button
                // available answers "You don't have permission to delete these
                // messages". The entry point must carry the same permission as
                // the action it leads to.
                showSelect={!!onSelect && showDelete}
                showReply={!!onReply}
                isImage={!!messageImageUri}
                showCopy={!isAttachment || !!hasCaption}
                isAttachment={isAttachment}
                isTextMessage={!isAttachment && !messageImageUri}
              />
            </Animated.View>
          </Pressable>
        </ScrollView>
      </View>
    </Wrapper>
  );
}
