import { StyleSheet } from "react-native";
import type { Theme } from "@/ui/theme";

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: theme.colors.background,
    },
    content: {
      paddingHorizontal: 16,
      paddingBottom: 100,
    },
    emptyContainer: {
      flex: 1,
      justifyContent: "center",
      alignItems: "center",
      paddingVertical: 60,
    },
    emptyText: {
      fontSize: 18,
      fontWeight: "600",
      color: theme.colors.textSecondary,
      marginTop: 16,
      textAlign: "center",
    },
    groupCard: {
      marginBottom: 12,
      paddingHorizontal: 16,
      paddingVertical: 12,
    },
    groupContent: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
    },
    groupInfo: {
      flex: 1,
      marginLeft: 12,
    },
    groupName: {
      fontSize: 16,
      fontWeight: "600",
      color: theme.colors.text,
      marginBottom: 4,
    },
    groupDescription: {
      fontSize: 14,
      color: theme.colors.textSecondary,
    },
    blockedAt: {
      fontSize: 12,
      color: theme.colors.textSecondary,
      marginTop: 4,
    },
    unblockButton: {
      paddingHorizontal: 12,
      paddingVertical: 8,
      borderRadius: 8,
      backgroundColor: theme.colors.primary + "15",
    },
    unblockButtonText: {
      fontSize: 12,
      fontWeight: "600",
      color: theme.colors.primary,
    },
    loadingText: {
      fontSize: 16,
      color: theme.colors.textSecondary,
      textAlign: "center",
      marginTop: 20,
    },
  });
