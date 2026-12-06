/**
 * Verify Recovery Phrase Step Styles
 */

import type { Theme } from "@/ui/theme";
import { StyleSheet } from "react-native";

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    container: {
      flex: 1,
      padding: 20,
      alignItems: "center",
      justifyContent: "center",
    },
    scrollContent: {
      flexGrow: 1,
      paddingTop: 80, // Space for absolute header
    },
    title: {
      fontSize: 24,
      fontWeight: "bold",
      color: theme.colors.text,
      marginBottom: 16,
      textAlign: "center",
    },
    description: {
      fontSize: 16,
      color: theme.colors.textSecondary,
      marginBottom: 24,
      textAlign: "center",
    },
    logoutButton: {
      padding: 12,
      alignItems: "center",
      marginBottom: 16,
    },
    logoutButtonText: {
      fontSize: 16,
      color: theme.colors.textSecondary,
      textDecorationLine: "underline",
    },
    warning: {
      fontSize: 14,
      color: theme.colors.error || "#ff4444",
      textAlign: "center",
      padding: 12,
      backgroundColor: "rgba(255, 68, 68, 0.1)",
      borderRadius: 8,
      marginTop: 16,
    },
    helperText: {
      fontSize: 14,
      color: theme.colors.textSecondary,
      textAlign: "center",
      padding: 12,
      marginTop: 8,
    },
    verifyingContainer: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      padding: 12,
      marginTop: 12,
    },
    verifyingText: {
      fontSize: 14,
      color: theme.colors.textSecondary,
      marginLeft: 8,
    },
    verifyButton: {
      backgroundColor: theme.colors.primary,
      paddingVertical: 16,
      paddingHorizontal: 32,
      borderRadius: 12,
      marginTop: 24,
      width: "100%",
      alignItems: "center",
    },
    verifyButtonDisabled: {
      backgroundColor: theme.colors.textSecondary,
      opacity: 0.4,
    },
    verifyButtonText: {
      fontSize: 18,
      fontWeight: "600",
      color: "#000000",
    },
  });
