/**
 * EmptyState Styles
 */

import { StyleSheet } from "react-native";
import type { Theme } from "@/ui/theme";

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    container: {
      justifyContent: "center",
      alignItems: "center",
      padding: theme.spacing.xl,
    },
    icon: {
      fontSize: 48,
      marginBottom: theme.spacing.md,
    },
    message: {
      fontSize: theme.typography.fontSize.md,
      color: theme.colors.textSecondary,
      textAlign: "center",
    },
  });
