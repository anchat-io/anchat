import { StyleSheet } from "react-native";
import { Theme } from "@/ui/theme";

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: "rgba(0, 0, 0, 0.90)",
    },
    backgroundImage: {
      flex: 1,
    },
    loadingContainer: {
      flex: 1,
      justifyContent: "center",
      alignItems: "center",
    },
    contentContainer: {
      flex: 1,
    },
    emptyContainer: {
      flex: 1,
      justifyContent: "center",
      alignItems: "center",
      paddingHorizontal: 32,
      gap: 12,
    },
    emptyTitle: {
      fontSize: 20,
      fontWeight: "600",
      marginTop: 16,
      textAlign: "center",
    },
    emptySubtext: {
      fontSize: 15,
      textAlign: "center",
      lineHeight: 22,
    },
    hintText: {
      fontSize: 13,
      textAlign: "center",
      marginTop: 8,
      fontWeight: "500",
    },
    sendingContainer: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      paddingTop: 16,
      paddingHorizontal: 20,
      gap: 8,
      backgroundColor: theme.colors.surface,
      borderTopWidth: 1,
      borderTopColor: theme.colors.border,
    },
    requestButtonWrap: {
      paddingHorizontal: 16,
    },
    requestButton: {
      backgroundColor: theme.colors.primary,
      borderRadius: 12,
      paddingVertical: 14,
      alignItems: "center",
    },
    requestButtonPressed: {
      opacity: 0.85,
    },
    requestButtonText: {
      color: theme.colors.background,
      fontWeight: "600",
      fontSize: 16,
    },
    sendingText: {
      fontSize: 14,
      fontWeight: "500",
    },
  });
