import { StyleSheet } from "react-native";
import type { Theme } from "@/ui/theme";

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    container: { flex: 1, backgroundColor: theme.colors.background },
    content: { paddingHorizontal: 16, paddingBottom: 48, alignItems: "stretch" },
    tabs: {
      flexDirection: "row",
      borderRadius: 12,
      borderWidth: 1,
      borderColor: theme.colors.border,
      overflow: "hidden",
      marginBottom: 24,
    },
    tab: { flex: 1, paddingVertical: 12, alignItems: "center" },
    tabOn: { backgroundColor: theme.colors.primary },
    tabText: { fontSize: 15, fontWeight: "600", color: theme.colors.text },
    tabTextOn: { color: theme.colors.background },
    intro: {
      fontSize: 15,
      lineHeight: 22,
      color: theme.colors.textSecondary,
      marginBottom: 24,
      textAlign: "center",
    },
    // Fixed black-on-white regardless of theme: a QR in theme colours fails on
    // scanners that expect dark-on-light and do not invert.
    qrCard: {
      alignSelf: "center",
      backgroundColor: "#FFFFFF",
      padding: 16,
      borderRadius: 16,
      marginBottom: 16,
    },
    qrPlaceholder: {
      width: 242,
      height: 242,
      alignItems: "center",
      justifyContent: "center",
      alignSelf: "center",
      marginBottom: 16,
    },
    countdown: {
      fontSize: 17,
      fontWeight: "600",
      textAlign: "center",
      color: theme.colors.text,
      marginBottom: 8,
      fontVariant: ["tabular-nums"],
    },
    hint: {
      fontSize: 13,
      lineHeight: 19,
      textAlign: "center",
      color: theme.colors.textSecondary,
      marginBottom: 24,
    },
    message: {
      fontSize: 15,
      lineHeight: 22,
      textAlign: "center",
      color: theme.colors.text,
      marginBottom: 16,
    },
    button: {
      borderRadius: 12,
      paddingVertical: 14,
      alignItems: "center",
      backgroundColor: theme.colors.primary,
      marginBottom: 12,
    },
    buttonGhost: {
      backgroundColor: "transparent",
      borderWidth: 1,
      borderColor: theme.colors.border,
    },
    buttonText: { fontSize: 16, fontWeight: "600", color: theme.colors.background },
    buttonGhostText: { color: theme.colors.text },
    buttonDisabled: { opacity: 0.5 },
    sendingNote: { marginTop: 16 },
    centered: { alignItems: "center", paddingTop: 48 },
    // Whether this phone vouches for the friend.
    verifyCard: { borderRadius: 12, borderWidth: 1, padding: 14, marginBottom: 20 },
    verifyOk: { borderColor: theme.colors.success },
    verifyWarn: { borderColor: theme.colors.error },
    verifyTitle: { fontSize: 15, fontWeight: "700", color: theme.colors.text, marginBottom: 6 },
    verifyBody: { fontSize: 14, lineHeight: 20, color: theme.colors.textSecondary },
    // The add-friend choice: two large cards, never an alert.
    choice: {
      borderRadius: 16,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface,
      padding: 20,
      marginBottom: 16,
      flexDirection: "row",
      alignItems: "center",
    },
    choiceIcon: { marginRight: 16 },
    choiceText: { flex: 1 },
    choiceTitle: { fontSize: 18, fontWeight: "700", color: theme.colors.text, marginBottom: 4 },
    choiceBody: { fontSize: 14, lineHeight: 20, color: theme.colors.textSecondary },
  });
