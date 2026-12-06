/**
 * MnemonicStep Styles
 */

import type { Theme } from "@/ui/theme";
import { StyleSheet } from "react-native";

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    container: {
      flex: 1,
      minHeight: "100%",
      paddingTop: 40,
    },
    // The column inside the scroll view: the outer container already gives the
    // space under the header, so this adds none (doubled, it pushed the content 40 too far down).
    content: {
      flex: 1,
    },
    scrollContent: {
      flexGrow: 1,
      padding: 20,
      paddingTop: 80, // Space for absolute header
    },
    title: {
      fontSize: 24,
      fontWeight: "bold",
      color: theme.colors.text,
      marginBottom: 16,
      textAlign: "center",
    },
    warning: {
      fontSize: 14,
      color: theme.colors.error || "#ff4444",
      marginBottom: 24,
      textAlign: "center",
      padding: 12,
      backgroundColor: "rgba(255, 68, 68, 0.1)",
      borderRadius: 8,
    },
    mnemonicContainer: {
      flexDirection: "row",
      flexWrap: "wrap",
      justifyContent: "space-between",
      marginBottom: 24,
      padding: 16,
      backgroundColor: theme.colors.surface || "#f5f5f5",
      borderRadius: 12,
      borderWidth: 1,
      borderColor: theme.colors.border || "#e0e0e0",
    },
    wordChip: {
      flexDirection: "row",
      alignItems: "center",
      width: "48%",
      marginBottom: 12,
      padding: 8,
      backgroundColor: theme.colors.background || "#ffffff",
      borderRadius: 8,
    },
    wordNumber: {
      fontSize: 12,
      fontWeight: "600",
      color: theme.colors.textSecondary || "#666",
      marginRight: 8,
      minWidth: 24,
    },
    wordText: {
      fontSize: 16,
      fontWeight: "500",
      color: theme.colors.text,
      flex: 1,
    },
    copyButton: {
      padding: 12,
      backgroundColor: theme.colors.surface || "#f0f0f0",
      borderRadius: 8,
      marginBottom: 16,
      width: "100%",
      alignItems: "center",
    },
    copyButtonText: {
      fontSize: 16,
      fontWeight: "600",
      color: theme.colors.primary,
    },
    continueButton: {
      padding: 12,
      backgroundColor: "transparent",
      borderRadius: 12,
      width: "100%",
      alignItems: "center",
      borderWidth: 1.5,
      borderColor: theme.colors.primary,
    },
    continueButtonText: {
      fontSize: 16,
      fontWeight: "bold",
      color: theme.colors.primary,
    },
    generatingText: {
      marginTop: 16,
      fontSize: 16,
      color: theme.colors.textSecondary,
    },
    errorText: {
      fontSize: 16,
      color: theme.colors.error || "#ff4444",
      textAlign: "center",
    },
    quizInstructions: {
      fontSize: 16,
      color: theme.colors.text,
      marginBottom: 24,
      textAlign: "center",
    },
    quizContainer: {
      width: "100%",
      marginBottom: 24,
    },
    quizSlot: {
      flexDirection: "row",
      alignItems: "center",
      marginBottom: 16,
    },
    quizSlotNumber: {
      fontSize: 18,
      fontWeight: "bold",
      color: theme.colors.text,
      marginRight: 12,
      minWidth: 32,
    },
    quizSlotContent: {
      flex: 1,
      padding: 16,
      backgroundColor: theme.colors.surface || "#f5f5f5",
      borderRadius: 8,
      borderWidth: 2,
      borderColor: theme.colors.border || "#e0e0e0",
      minHeight: 50,
      justifyContent: "center",
    },
    quizSlotFilled: {
      borderColor: theme.colors.primary,
      backgroundColor: theme.colors.background || "#ffffff",
    },
    quizSlotPlaceholder: {
      fontSize: 16,
      color: theme.colors.textSecondary || "#999",
    },
    quizSlotWord: {
      fontSize: 16,
      fontWeight: "600",
      color: theme.colors.text,
    },
    wordOptionsContainer: {
      flexDirection: "row",
      flexWrap: "wrap",
      justifyContent: "space-between",
      width: "100%",
    },
    wordOption: {
      width: "48%",
      padding: 12,
      marginBottom: 12,
      backgroundColor: theme.colors.surface || "#f5f5f5",
      borderRadius: 8,
      borderWidth: 1,
      borderColor: theme.colors.border || "#e0e0e0",
      alignItems: "center",
    },
    wordOptionSelected: {
      backgroundColor: theme.colors.primary,
      borderColor: theme.colors.primary,
    },
    wordOptionDisabled: {
      opacity: 0.5,
    },
    wordOptionText: {
      fontSize: 16,
      fontWeight: "500",
      color: theme.colors.text,
    },
    wordOptionTextSelected: {
      color: "#000000",
    },
    savingContainer: {
      flexDirection: "row",
      alignItems: "center",
      marginTop: 16,
    },
    savingText: {
      marginLeft: 8,
      fontSize: 16,
      color: theme.colors.textSecondary,
    },
    validatingContainer: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
    },
    validatingText: {
      fontSize: 14,
      fontWeight: "500",
    },
    quizSlotWordContainer: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      width: "100%",
    },
    deleteButton: {
      fontSize: 20,
      fontWeight: "bold",
      color: theme.colors.error || "#ff4444",
      padding: 8,
      marginLeft: 8,
    },
  });
