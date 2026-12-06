import { StyleSheet } from "react-native";
import type { Theme } from "@/ui/theme";

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    container: { flex: 1, backgroundColor: theme.colors.background },
    content: { paddingHorizontal: 16, paddingBottom: 48 },
    intro: {
      fontSize: 14,
      lineHeight: 20,
      color: theme.colors.textSecondary,
      marginBottom: 20,
    },
    alert: {
      borderRadius: 14,
      borderWidth: 1,
      backgroundColor: theme.colors.surface,
      padding: 14,
      marginBottom: 20,
    },
    alertTitle: { fontSize: 15, fontWeight: "700", marginBottom: 5 },
    alertBody: {
      fontSize: 13,
      lineHeight: 19,
      color: theme.colors.textSecondary,
    },
    alertAction: {
      marginTop: 12,
      fontSize: 14,
      fontWeight: "700",
      color: theme.colors.primary,
    },
    card: {
      borderRadius: 14,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface,
      overflow: "hidden",
    },
    linkCard: { marginBottom: 20 },
    row: {
      flexDirection: "row",
      alignItems: "center",
      gap: 12,
      paddingVertical: 14,
      paddingHorizontal: 14,
    },
    rowDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: theme.colors.border,
      marginLeft: 48,
    },
    rowText: { flex: 1 },
    rowTitle: { fontSize: 15, fontWeight: "600", color: theme.colors.text },
    rowSub: { fontSize: 12, color: theme.colors.textSecondary, marginTop: 2 },
    thisChip: {
      fontSize: 11,
      fontWeight: "700",
      color: theme.colors.success,
      letterSpacing: 0.3,
    },
    removeAction: {
      fontSize: 13,
      fontWeight: "700",
    },
    removeAll: { alignItems: "center", paddingVertical: 14, marginTop: 8 },
    pendingAction: {
      fontSize: 13,
      fontWeight: "600",
      color: theme.colors.textSecondary,
    },
    sectionLabel: {
      fontSize: 12,
      fontWeight: "700",
      letterSpacing: 0.5,
      textTransform: "uppercase",
      color: theme.colors.textSecondary,
      marginTop: 28,
      marginBottom: 8,
    },
    footNote: {
      fontSize: 12,
      lineHeight: 18,
      color: theme.colors.textSecondary,
      marginTop: 16,
    },
    centered: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      paddingHorizontal: 32,
      gap: 12,
    },
    emptyText: {
      fontSize: 15,
      lineHeight: 22,
      color: theme.colors.textSecondary,
      textAlign: "center",
    },
    errorText: {
      fontSize: 14,
      lineHeight: 20,
      color: theme.colors.error,
      textAlign: "center",
    },
  });
