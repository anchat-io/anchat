import { StyleSheet } from "react-native";
import { Theme } from "@/ui/theme";
import { COMPOSER_OVERLAP } from "../components/floatingButtonsLayout";

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    container: {
      flex: 1,
      // The dark scrim moved into ChatBackground so it applies
      // only over the default bg-1.png photo. Painting it here covered every
      // chosen background as well, and the generated designs — which carry
      // their own dark base and are deliberately low-contrast — turned solid
      // black, looking as though the picker had done nothing.
      backgroundColor: "transparent",
    },
    backgroundImage: {
      flex: 1,
    },
    // Reaches DOWN behind the composer so the chat scrolls through its
    // translucent bar; in flow the list would stop at its top edge and there
    // would be nothing to see through.
    //
    // A CONSTANT, not the composer's height. `flex: 1` already sizes this
    // against the composer — the box's bottom IS the composer's top, tracked by
    // layout. Pulling it down by a measured height applied that height twice and
    // made the newest message bounce on every composer resize. The list adds the
    // same constant back in its own bottom padding, so the content does not move
    // at all: the negative margin moves the BOX. See COMPOSER_OVERLAP.
    messagesContainer: {
      flex: 1,
      marginBottom: -COMPOSER_OVERLAP,
    },
    centerContainer: {
      flex: 1,
      justifyContent: "center",
      alignItems: "center",
      paddingHorizontal: 20,
    },
    emptyContainer: {
      flex: 1,
      justifyContent: "center",
      alignItems: "center",
      paddingHorizontal: 20,
    },
    emptyText: {
      fontSize: 18,
      fontWeight: "600",
      marginBottom: 8,
      textAlign: "center",
    },
    emptySubtext: {
      fontSize: 14,
      textAlign: "center",
    },
    messageListContent: {
      paddingHorizontal: 12,
      paddingVertical: 16,
      // Inverted list: paddingTop is space near input (bottom of screen)
      paddingTop: 100,
      // paddingBottom is set dynamically in ChatScreen based on safe area insets
    },
    errorText: {
      fontSize: 16,
      fontWeight: "500",
      textAlign: "center",
    },
    loadingMoreContainer: {
      paddingVertical: 12,
      alignItems: "center",
      flexDirection: "row",
      justifyContent: "center",
    },
    loadingText: {
      fontSize: 12,
      fontWeight: "500",
    },
    startOfConversationContainer: {
      paddingVertical: 16,
      alignItems: "center",
    },
    startText: {
      fontSize: 12,
      fontWeight: "500",
    },
    flexOne: {
      flex: 1,
    },
    // Scroll Down Button Container — `bottom` is ALWAYS overridden inline in
    // ChatScreen with FLOATING_BUTTON_BASE_BOTTOM (+ a stack offset when other
    // floating buttons are present). This 0 is a placeholder.
    //
    // It used to name floatingButtonBaseBottom(composerHeight), a function
    // since deleted along with every other attempt to measure the composer.
    // The distance is a constant now, and a comment promising a measurement
    // that no longer happens is worse than none.
    scrollDownButtonContainer: {
      position: "absolute",
      bottom: 0,
      right: 12,
      zIndex: 20,
    },
    // Scroll Down Button - matches ChatInput send button exactly
    scrollDownButton: {
      width: 48,
      height: 48,
      borderRadius: 24,
      justifyContent: "center",
      alignItems: "center",
      overflow: "hidden",
    },
    scrollDownButtonContent: {
      width: "100%",
      height: "100%",
      justifyContent: "center",
      alignItems: "center",
    },
    // Fallback wrapper for BlurView
    scrollDownBlurWrapper: {
      width: 48,
      height: 48,
      borderRadius: 24,
      overflow: "hidden",
    },
    scrollDownBlurInner: {
      width: "100%",
      height: "100%",
      justifyContent: "center",
      alignItems: "center",
      backgroundColor: "rgba(255, 255, 255, 0.08)",
    },
    // Badge for new messages on scroll down button - Matches ReactionNotification badge
    scrollDownBadge: {
      position: "absolute",
      top: -4,
      right: -4,
      backgroundColor: "rgba(0, 0, 0, 0.6)",
      borderRadius: 10,
      minWidth: 18,
      height: 18,
      justifyContent: "center",
      alignItems: "center",
      paddingHorizontal: 4,
      borderWidth: 1.5,
      borderColor: theme.colors.primary,
      zIndex: 30,
    },
    scrollDownBadgeText: {
      color: theme.colors.primary,
      fontSize: 10,
      fontWeight: "bold",
    },
    // Pending Request UI Styles
    pendingRequestActions: {
      backgroundColor: theme.colors.surface,
      paddingHorizontal: 16,
      paddingVertical: 16,
      borderTopWidth: 1,
      borderTopColor: theme.colors.border,
    },
    pendingRequestText: {
      fontSize: 14,
      color: theme.colors.textSecondary,
      textAlign: "center",
      marginBottom: 12,
    },
    pendingRequestHint: {
      backgroundColor: theme.colors.surface,
      paddingHorizontal: 16,
      paddingVertical: 10,
      borderTopWidth: 1,
      borderTopColor: theme.colors.border,
    },
    pendingRequestHintText: {
      fontSize: 13,
      color: theme.colors.textSecondary,
      textAlign: "center",
    },
    pendingRequestButtons: {
      flexDirection: "row",
      gap: 12,
    },
    acceptButton: {
      flex: 1,
      backgroundColor: theme.colors.primary,
      paddingVertical: 12,
      borderRadius: 12,
      alignItems: "center",
      justifyContent: "center",
    },
    acceptButtonText: {
      color: "#FFFFFF",
      fontSize: 16,
      fontWeight: "600",
    },
    blockButton: {
      flex: 1,
      backgroundColor: theme.colors.error + "20",
      borderWidth: 1,
      borderColor: theme.colors.error,
      paddingVertical: 12,
      borderRadius: 12,
      alignItems: "center",
      justifyContent: "center",
    },
    blockButtonText: {
      color: theme.colors.error,
      fontSize: 16,
      fontWeight: "600",
    },
    // Copied Toast Overlay
    copiedOverlay: {
      position: "absolute",
      top: "40%",
      alignSelf: "center",
      backgroundColor: "rgba(0, 0, 0, 0.8)",
      paddingHorizontal: 20,
      paddingVertical: 10,
      borderRadius: 20,
      zIndex: 1000,
    },
    copiedText: {
      color: "#FFFFFF",
      fontSize: 14,
      fontWeight: "600",
    },
    loadingMoreIndicator: {
      marginRight: 8,
    },
  });
