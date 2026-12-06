/**
 * SearchNoResults styles — kept in a separate module (the repo convention) so
 * usage tracking works and the styles read the theme.
 */
import { StyleSheet } from "react-native";
import type { Theme } from "@/ui/theme";

/**
 * Room left for the floating search bar above the keyboard: its row (10 pt
 * padding around a 17 pt input in an 8–10 pt pill) plus iOS's glass margin.
 * Only the centering depends on it, so a few points either way do not show.
 */
export const SEARCH_BAR_CLEARANCE = 72;

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    overlay: {
      ...StyleSheet.absoluteFill,
      justifyContent: "center",
      alignItems: "center",
      paddingHorizontal: theme.spacing.xl,
    },
    iconCircle: {
      width: 64,
      height: 64,
      borderRadius: 32,
      backgroundColor: theme.colors.primary + "1A",
      alignItems: "center",
      justifyContent: "center",
      marginBottom: 14,
    },
    title: {
      fontSize: 17,
      fontWeight: "700",
      color: theme.colors.text,
      marginBottom: 6,
      textAlign: "center",
    },
    subtitle: {
      fontSize: 14,
      lineHeight: 20,
      color: theme.colors.textSecondary,
      textAlign: "center",
      maxWidth: 280,
    },
  });
