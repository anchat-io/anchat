import { StyleSheet } from "react-native";
import type { Theme } from "@/ui/theme";

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    wrapper: {
      marginHorizontal: 8,
      marginBottom: 8,
    },
    container: {
      flexDirection: "row",
      alignItems: "center",
      paddingHorizontal: 12,
      paddingVertical: 10,
      backgroundColor: "rgba(30, 30, 30, 0.95)",
      borderTopWidth: 1,
      borderTopColor: "rgba(255, 255, 255, 0.1)",
    },
    glassContainer: {
      width: "100%",
      borderRadius: 20,
      overflow: "hidden",
    },
    glassInner: {
      flexDirection: "row",
      alignItems: "center",
      paddingHorizontal: 12,
      paddingVertical: 10,
      minHeight: 52,
    },
    contentRow: {
      flexDirection: "row",
      alignItems: "center",
      paddingHorizontal: 12,
      paddingVertical: 10,
      width: "100%",
      height: "100%",
    },
    blurContainer: {
      borderRadius: 20,
      overflow: "hidden",
      backgroundColor: "rgba(60, 60, 60, 0.95)",
    },
    blurInner: {
      flexDirection: "row",
      alignItems: "center",
      paddingHorizontal: 12,
      paddingVertical: 10,
      minHeight: 52,
    },
    previewContainer: {
      flex: 1,
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
    },
    iconContainer: {
      width: 28,
      height: 28,
      borderRadius: 14,
      backgroundColor: "rgba(0, 206, 209, 0.15)",
      justifyContent: "center",
      alignItems: "center",
    },
    textContainer: {
      flex: 1,
    },
    replyingTo: {
      fontSize: 12,
      fontWeight: "600",
      color: theme.colors.primary,
      marginBottom: 2,
    },
    preview: {
      fontSize: 13,
      color: "rgba(255, 255, 255, 0.6)",
    },
    cancelButton: {
      width: 32,
      height: 32,
      borderRadius: 16,
      backgroundColor: "rgba(255, 255, 255, 0.1)",
      justifyContent: "center",
      alignItems: "center",
      marginLeft: 8,
    },
  });
