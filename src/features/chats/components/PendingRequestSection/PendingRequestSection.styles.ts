/**
 * PendingRequestSection Styles
 */

import { StyleSheet } from "react-native";
import type { Theme } from "@/ui/theme";

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    container: {
      paddingHorizontal: 16,
      paddingVertical: 16,
      backgroundColor: theme.colors.backgroundSecondary,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: theme.colors.border,
    },

    text: {
      fontSize: 14,
      color: theme.colors.textSecondary,
      textAlign: "center",
      marginBottom: 12,
    },

    buttons: {
      flexDirection: "row",
      justifyContent: "center",
      gap: 12,
    },

    acceptButton: {
      backgroundColor: theme.colors.primary,
      paddingHorizontal: 24,
      paddingVertical: 10,
      borderRadius: 20,
    },

    acceptButtonText: {
      color: "#000000",
      fontSize: 15,
      fontWeight: "600",
    },

    blockButton: {
      backgroundColor: theme.colors.backgroundSecondary,
      paddingHorizontal: 24,
      paddingVertical: 10,
      borderRadius: 20,
      borderWidth: 1,
      borderColor: theme.colors.border,
    },

    blockButtonText: {
      color: theme.colors.error,
      fontSize: 15,
      fontWeight: "600",
    },
  });
