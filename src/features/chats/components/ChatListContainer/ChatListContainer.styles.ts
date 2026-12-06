/**
 * ChatListContainer Styles
 */

import { StyleSheet, Platform } from "react-native";
import type { Theme } from "@/ui/theme";

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    container: {
      flex: 1,
    },
    listContent: {
      paddingBottom: 100, // Extra padding to avoid content being hidden behind tab bar
    },
    // Absolute overlay so the empty block sits in the TRUE screen center,
    // independent of any header banner (Sent Requests) or list padding.
    emptyOverlay: {
      ...StyleSheet.absoluteFill,
      justifyContent: "center",
      alignItems: "center",
      padding: theme.spacing.xl,
    },
    emptyIconCircle: {
      width: 76,
      height: 76,
      borderRadius: 38,
      backgroundColor: theme.colors.primary + "1A",
      alignItems: "center",
      justifyContent: "center",
      marginBottom: 18,
    },
    emptyTitle: {
      fontSize: 18,
      fontWeight: "700",
      color: theme.colors.text,
      marginBottom: 6,
      textAlign: "center",
    },
    emptySubtitle: {
      fontSize: 14,
      lineHeight: 20,
      color: theme.colors.textSecondary,
      textAlign: "center",
      maxWidth: 280,
    },
    emptyActionButton: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 8,
      backgroundColor: theme.colors.primary,
      paddingVertical: 14,
      borderRadius: 14,
      marginTop: 20,
      // Match the Chats empty-state button width (emptyActions maxWidth 320).
      width: "100%",
      maxWidth: 320,
      alignSelf: "center",
    },
    emptyActionButtonText: {
      fontSize: 15,
      fontWeight: "600",
      color: theme.colors.background,
    },
    refreshIndicator: {
      position: "absolute",
      top: 10,
      left: 0,
      right: 0,
      alignItems: "center",
      zIndex: 100,
    },
  });
