/**
 * ChatListItem Styles
 */

import { StyleSheet } from "react-native";
import type { Theme } from "@/ui/theme";

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    container: {
      flexDirection: "row",
      alignItems: "center",
      paddingVertical: theme.spacing.sm,
      borderRadius: theme.borderRadius.lg,
      marginBottom: 0,
      marginHorizontal: theme.spacing.md,
    },
    /** The press wash over the card alone: the container's gutters and corners. */
    separator: {
      height: 1,
      backgroundColor: `rgba(255, 255, 255, 0.05)`,
      marginHorizontal: theme.spacing.md,
      marginVertical: theme.spacing.xs / 2,
    },
    content: {
      flex: 1,
      marginLeft: theme.spacing.md,
    },
    header: {
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
      marginBottom: theme.spacing.xs,
    },
    nameContainer: {
      flexDirection: "row",
      alignItems: "center",
      flex: 1,
    },
    name: {
      fontSize: theme.typography.fontSize.md,
      fontWeight: theme.typography.fontWeight.semibold as any,
      color: theme.colors.text,
      letterSpacing: theme.typography.letterSpacing.tight,
    },
    verifiedBadge: {
      marginLeft: theme.spacing.xs,
      justifyContent: "center",
      alignItems: "center",
    },
    mutedBadge: {
      marginLeft: theme.spacing.xs,
      justifyContent: "center",
      alignItems: "center",
      opacity: 0.7,
    },
    publicBadge: {
      marginLeft: theme.spacing.xs,
      justifyContent: "center",
      alignItems: "center",
    },
    timestamp: {
      fontSize: theme.typography.fontSize.xs,
      color: theme.colors.textSecondary,
      marginLeft: theme.spacing.sm,
      opacity: 0.8,
    },
    messageRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
    },
    message: {
      fontSize: theme.typography.fontSize.sm,
      color: theme.colors.textSecondary,
      flex: 1,
      flexShrink: 1,
      opacity: 0.85,
      marginRight: 4,
    },
    messageUnread: {
      fontWeight: theme.typography.fontWeight.semibold as any,
      color: theme.colors.text,
      opacity: 1,
    },
    badgesContainer: {
      flexDirection: "row",
      alignItems: "center",
      marginLeft: theme.spacing.sm,
      gap: 6,
      flexShrink: 0,
    },
    reactionBadge: {
      backgroundColor: theme.colors.surface,
      borderRadius: 10,
      width: 22,
      height: 22,
      justifyContent: "center",
      alignItems: "center",
      borderWidth: 1.5,
      borderColor: theme.colors.primary,
    },
    reactionEmoji: {
      fontSize: 16,
    },
    unreadBadge: {
      backgroundColor: theme.colors.surface,
      borderRadius: theme.borderRadius.pill,
      minWidth: 22,
      height: 22,
      justifyContent: "center",
      alignItems: "center",
      paddingHorizontal: 7,
      borderWidth: 1.5,
      borderColor: theme.colors.primary,
    },
    unreadText: {
      color: theme.colors.primary,
      fontSize: theme.typography.fontSize.xs,
      fontWeight: theme.typography.fontWeight.bold as any,
      textAlign: "center",
      // A number that changes keeps its width (no custom font).
      fontVariant: ["tabular-nums"],
    },
    friendContent: {
      flex: 1,
      flexDirection: "row",
      alignItems: "center",
      marginLeft: theme.spacing.md,
    },
    friendTextColumn: {
      flex: 1,
      justifyContent: "center",
      marginRight: theme.spacing.lg,
    },
    // Sits at the trailing edge of a friend row. `flexShrink: 0` so the name
    // gives up space before the chip does — a truncated "Re-veri…" is worse
    // than a shorter name, because the chip is the part that is asking for
    // something.
    trustChip: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      flexShrink: 0,
      paddingHorizontal: 8,
      paddingVertical: 4,
      borderRadius: 999,
      borderWidth: 1,
    },
    trustChipText: {
      fontSize: 11,
      fontWeight: "700",
      letterSpacing: 0.2,
    },
    actionButtons: {
      flexDirection: "row",
      alignItems: "center",
      gap: 14,
      flexShrink: 0,
      marginLeft: theme.spacing.sm,
    },
    actionButton: {
      width: 38,
      height: 38,
      borderRadius: 19,
      justifyContent: "center",
      alignItems: "center",
    },
  });
