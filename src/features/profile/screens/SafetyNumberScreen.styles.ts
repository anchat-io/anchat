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
      paddingBottom: 48,
    },
    intro: {
      fontSize: 15,
      lineHeight: 22,
      color: theme.colors.textSecondary,
      marginBottom: 24,
    },
    sectionLabel: {
      fontSize: 13,
      fontWeight: "700",
      letterSpacing: 0.5,
      textTransform: "uppercase",
      color: theme.colors.textSecondary,
      marginBottom: 8,
    },
    sectionHint: {
      fontSize: 13,
      lineHeight: 19,
      color: theme.colors.textSecondary,
      marginTop: 8,
      marginBottom: 24,
    },
    // Monospaced and generously spaced: these get read aloud, digit by digit,
    // and a proportional font makes a 60-digit string hard to keep place in.
    digits: {
      fontFamily: "Courier",
      fontSize: 19,
      lineHeight: 30,
      letterSpacing: 1.5,
      color: theme.colors.text,
    },
    qrCard: {
      alignSelf: "center",
      backgroundColor: "#FFFFFF",
      padding: 16,
      borderRadius: 16,
      marginBottom: 24,
    },
    deviceRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
      marginTop: 4,
      marginBottom: 8,
    },
    deviceText: {
      fontSize: 14,
      color: theme.colors.textSecondary,
    },
    banner: {
      borderRadius: 12,
      padding: 14,
      marginBottom: 20,
      borderWidth: 1,
    },
    bannerTitle: {
      fontSize: 15,
      fontWeight: "700",
      marginBottom: 4,
    },
    bannerBody: {
      fontSize: 14,
      lineHeight: 20,
    },
    warnRow: {
      flexDirection: "row",
      alignItems: "flex-start",
      gap: 8,
      marginTop: 2,
      marginBottom: 4,
    },
    warnText: {
      flex: 1,
      fontSize: 13,
      lineHeight: 19,
      color: theme.colors.textSecondary,
    },
    actions: {
      marginTop: 24,
      gap: 12,
    },
    button: {
      borderRadius: 12,
      paddingVertical: 14,
      alignItems: "center",
      justifyContent: "center",
    },
    // The scan button and the "Or read this out" heading are two separate
    // offers, not one control with a caption. Without the gap they read as a
    // single block and the heading looks like part of the button.
    scanButton: {
      marginBottom: 28,
    },
    buttonPrimary: {
      backgroundColor: theme.colors.primary,
    },
    buttonSecondary: {
      backgroundColor: "transparent",
      borderWidth: 1,
      borderColor: theme.colors.border,
    },
    buttonText: {
      fontSize: 16,
      fontWeight: "600",
    },
    centered: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      paddingHorizontal: 32,
    },
    notSharedTitle: {
      fontSize: 17,
      fontWeight: "700",
      color: theme.colors.text,
      marginBottom: 8,
      textAlign: "center",
    },
    emptyText: {
      fontSize: 15,
      lineHeight: 22,
      color: theme.colors.textSecondary,
      textAlign: "center",
    },
  });
