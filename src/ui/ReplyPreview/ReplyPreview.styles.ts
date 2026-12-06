import { StyleSheet } from "react-native";
import type { Theme } from "@/ui/theme";

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    container: {
      flexDirection: "row",
      alignItems: "stretch",
      paddingVertical: 6,
      paddingHorizontal: 8,
      marginBottom: 4,
      borderRadius: 8,
      backgroundColor: "rgba(255, 255, 255, 0.05)",
      minWidth: 120,
    },
    compactContainer: {
      paddingVertical: 4,
      paddingHorizontal: 6,
      marginBottom: 6,
    },
    bar: {
      width: 3,
      minHeight: 28,
      backgroundColor: theme.colors.primary,
      borderRadius: 2,
      marginRight: 8,
    },
    content: {
      flex: 1,
      justifyContent: "center",
      minWidth: 0, // Allow text to shrink and ellipsize properly
    },
    senderName: {
      fontSize: 12,
      fontWeight: "600",
      color: theme.colors.primary,
      marginBottom: 2,
    },
    messagePreview: {
      fontSize: 13,
      color: "rgba(255, 255, 255, 0.7)",
      lineHeight: 16,
    },
    // Styles for user's own messages (different background)
    userContainer: {
      backgroundColor: "rgba(0, 0, 0, 0.15)",
    },
    userMessagePreview: {
      color: "rgba(255, 255, 255, 0.8)",
    },
  });
