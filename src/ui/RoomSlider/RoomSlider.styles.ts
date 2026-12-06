import { StyleSheet } from "react-native";
import type { Theme } from "@/ui/theme";

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export const styles = (theme: Theme) =>
  StyleSheet.create({
    container: {
      position: "absolute",
      // top is set dynamically via inline style using safe area insets
      // 12 = the ChatInput footer's paddingHorizontal (and the header's), so the
      // slider's left/right edges line up with the footer + header buttons.
      left: 12,
      right: 12,
      zIndex: 1000,
      elevation: 1000,
      borderRadius: 22,
      overflow: "hidden",
    },
    glassView: {
      borderRadius: 16,
      paddingHorizontal: 15,
      overflow: "hidden",
    },
    fallbackPanel: {
      borderRadius: 16,
      paddingHorizontal: 15,
      overflow: "hidden",
    },
    scrollView: {
      flexGrow: 0,
    },
    scrollContent: {
      flexDirection: "row",
      gap: 8,
      alignItems: "center",
      paddingVertical: 3,
    },
    roomButton: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      paddingHorizontal: 12,
      paddingVertical: 8,
      gap: 4,
      borderRadius: 50,
    },
    roomButtonSelected: {
      borderWidth: 0.5,
      borderColor: "cyan",
    },
    roomButtonGlass: {
      borderRadius: 50,
      overflow: "hidden",
      borderWidth: 1,
      borderColor: "cyan",
    },
    roomButtonInner: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      paddingHorizontal: 12,
      paddingVertical: 8,
      gap: 4,
    },
    roomEmoji: {
      fontSize: 18,
    },
    roomName: {
      fontSize: 15,
      fontWeight: "500",
      maxWidth: 120,
    },
    roomNameSelected: {
      fontWeight: "600",
    },
    // Sits where the count sits, and before it when both are showing — the
    // same order the chat list uses, so a reader learns one arrangement.
    reactionMark: {
      marginLeft: 4,
    },
    unreadBadge: {
      minWidth: 16,
      height: 16,
      borderRadius: 8,
      paddingHorizontal: 4,
      justifyContent: "center",
      alignItems: "center",
      marginLeft: 3,
    },
    unreadText: {
      fontSize: 10,
      fontWeight: "600",
    },
    // "There is unread that way" affordance. Sits ON the panel edge,
    // over the scrolling row, so it reads as part of the strip rather than as a
    // separate control. Full height + centred so the tap target covers the whole
    // edge, not just the pill.
    unreadJump: {
      position: "absolute",
      top: 0,
      bottom: 0,
      justifyContent: "center",
      paddingHorizontal: 4,
    },
    unreadJumpLeft: {
      left: 0,
    },
    unreadJumpRight: {
      right: 0,
    },
    unreadJumpPill: {
      flexDirection: "row",
      alignItems: "center",
      height: 18,
      borderRadius: 9,
      paddingHorizontal: 5,
      gap: 1,
    },
    unreadJumpText: {
      fontSize: 10,
      fontWeight: "700",
    },
  });
