/**
 * GlassHeader Styles
 */

import { Dimensions, StyleSheet } from "react-native";
import type { Theme } from "@/ui/theme";

const screenWidth = Dimensions.get("window").width;

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    container: {
      width: "100%",
      backgroundColor: "transparent",
      paddingHorizontal: theme.spacing.md,
      paddingBottom: theme.spacing.sm,
    },
    floating: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      zIndex: 100,
      elevation: 16, // Android: ensure header is in front of shadow
    },
    content: {
      flexDirection: "row",
      gap: 12,
      alignItems: "center",
      justifyContent: "space-between",
      backgroundColor: "transparent",
    },
    glassPanelWrapper: {
      borderRadius: 30,
      overflow: "hidden",
    },
    glassPanel: {
      paddingVertical: theme.spacing.sm,
      paddingHorizontal: theme.spacing.md,
      borderRadius: 36,
      minHeight: 44,
      maxWidth: "100%",
      justifyContent: "center",
      alignItems: "center",
      backgroundColor: "transparent",
    },
    fallbackPanel: {
      paddingHorizontal: theme.spacing.md,
      paddingVertical: 8,
      borderRadius: theme.borderRadius.pill,
      minHeight: 44,
      maxWidth: "100%",
      justifyContent: "center",
      alignItems: "center",
      backgroundColor: "rgba(28, 28, 30, 0.9)",
      borderWidth: 1,
      borderColor: "rgba(255, 255, 255, 0.1)",
    },
    title: {
      fontSize: 26,
      fontWeight: theme.typography.fontWeight.bold as any,
      letterSpacing: theme.typography.letterSpacing.tight,
      color: theme.colors.text,
    },
    locationText: {
      fontSize: theme.typography.fontSize.xs,
      fontWeight: theme.typography.fontWeight.semibold as any,
      letterSpacing: theme.typography.letterSpacing.normal,
      textAlign: "center",
      // The location in white; a connection state keeps its own colour.
      color: theme.colors.text,
      maxWidth: screenWidth * 0.5,
      flexShrink: 1,
    },
    locationRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      flexShrink: 1,
      minWidth: 0,
    },
    // The status pill's place in the row: it shrinks (its label ellipsizes) so the
    // row never runs past the screen.
    statusSlot: {
      flexShrink: 1,
      minWidth: 0,
    },
    titleRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
      flexShrink: 0,
    },
    // The waiting count (ST-1): a small teal chip after the label.
    waitingSlot: {
      marginLeft: 6,
    },
    waitingBadge: {
      minWidth: 18,
      height: 18,
      borderRadius: 9,
      paddingHorizontal: 5,
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: theme.colors.primary,
    },
    waitingText: {
      fontSize: 11,
      fontWeight: theme.typography.fontWeight.bold as any,
      color: theme.colors.background,
      fontVariant: ["tabular-nums"],
      textAlign: "center",
    },
  });
