/**
 * WordInput Styles
 * Styles for 12-word mnemonic input grid component
 */

import type { Theme } from "@/ui/theme";
import { StyleSheet } from "react-native";

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    container: {
      width: "100%",
      marginBottom: 24,
    },
    gridContainer: {
      width: "100%",
    },
    row: {
      flexDirection: "row",
      justifyContent: "space-between",
      marginBottom: 12,
      width: "100%",
      gap: 10,
    },
    lastRow: {
      marginBottom: 0,
    },
    wordInputWrapper: {
      flex: 1,
      position: "relative",
      minHeight: 50,
      width: "100%",
    },
    wordNumber: {
      fontSize: 11,
      fontWeight: "600",
      color: theme.colors.textSecondary,
      position: "absolute",
      left: 12,
      top: "50%",
      transform: [{ translateY: -5.5 }],
      zIndex: 1,
    },
    wordInput: {
      flex: 1,
      minWidth: 0,
      paddingHorizontal: 28,
      paddingVertical: 8,
      backgroundColor: theme.colors.surface,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: theme.colors.border || "#e0e0e0",
      fontSize: 14,
      color: theme.colors.text,
      fontFamily: "monospace",
      textAlign: "center",
      fontWeight: "500",
      width: "100%",
    },
    wordInputError: {
      borderColor: "#ff4444",
      backgroundColor: "rgba(255, 68, 68, 0.05)",
    },
    pasteContainer: {
      marginTop: 16,
      flexDirection: "row",
      gap: 8,
    },
    pasteButton: {
      flex: 1,
      paddingHorizontal: 12,
      paddingVertical: 10,
      backgroundColor: theme.colors.background || "#f0f0f0",
      borderRadius: 8,
      borderWidth: 1,
      borderColor: theme.colors.border || "#e0e0e0",
      alignItems: "center",
      justifyContent: "center",
    },
    pasteButtonText: {
      fontSize: 13,
      fontWeight: "600",
      color: theme.colors.primary,
    },
    clearButton: {
      flex: 1,
      paddingHorizontal: 12,
      paddingVertical: 10,
      backgroundColor: "rgba(255, 68, 68, 0.1)",
      borderRadius: 8,
      borderWidth: 1,
      borderColor: theme.colors.error || "#ff4444",
      alignItems: "center",
      justifyContent: "center",
    },
    clearButtonText: {
      fontSize: 13,
      fontWeight: "600",
      color: theme.colors.error || "#ff4444",
    },
    stats: {
      fontSize: 12,
      color: theme.colors.textSecondary,
      textAlign: "center",
      marginTop: 4,
    },
  });
