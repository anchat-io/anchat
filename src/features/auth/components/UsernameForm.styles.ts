import { StyleSheet, ViewStyle, TextStyle } from "react-native";
import type { Theme } from "@/ui/theme";

export const createStyles = (theme: Theme) => {
  return StyleSheet.create({
    container: {
      flex: 1,
      width: "100%",
      justifyContent: "flex-start",
      alignItems: "center",
      paddingHorizontal: theme.spacing.md,
      paddingTop: 140,
      gap: theme.spacing.md,
    } as ViewStyle,
    label: {
      fontSize: theme.typography.fontSize.lg,
      fontWeight: theme.typography.fontWeight.bold,
      marginBottom: theme.spacing.sm,
      color: theme.colors.text,
    } as TextStyle,
    hint: {
      fontSize: theme.typography.fontSize.sm,
      marginBottom: theme.spacing.md,
      color: theme.colors.textSecondary,
    } as TextStyle,
    inputContainer: {
      position: "relative",
      width: "100%",
    } as ViewStyle,
    input: {
      width: "100%",
      paddingVertical: theme.spacing.md,
      paddingHorizontal: theme.spacing.md,
      paddingRight: 48,
      borderRadius: theme.borderRadius.md,
      fontSize: theme.typography.fontSize.md,
      borderWidth: 2,
      backgroundColor: theme.colors.backgroundSecondary,
      color: theme.colors.text,
    } as TextStyle,
    inputError: {
      borderColor: theme.colors.error,
    } as TextStyle,
    inputSuccess: {
      borderColor: theme.colors.success,
    } as TextStyle,
    inputDefault: {
      borderColor: theme.colors.border,
    } as TextStyle,
    checkingIndicator: {
      position: "absolute",
      right: theme.spacing.md,
      top: 18,
    } as ViewStyle,
    availableIcon: {
      position: "absolute",
      right: theme.spacing.md,
      top: 14,
      fontSize: 24,
      color: theme.colors.success,
    } as TextStyle,
    unavailableIcon: {
      position: "absolute",
      right: theme.spacing.md,
      top: 14,
      fontSize: 24,
      color: theme.colors.error,
    } as TextStyle,
    errorText: {
      fontSize: theme.typography.fontSize.sm,
      marginTop: theme.spacing.sm,
      marginBottom: theme.spacing.sm,
      color: theme.colors.error,
    } as TextStyle,
    // The way out of an unrecoverable signup failure. Underlined
    // rather than a second filled button, so it reads as the alternative to
    // Continue and not as a competing primary action.
    restartText: {
      fontSize: theme.typography.fontSize.sm,
      marginBottom: theme.spacing.md,
      color: theme.colors.primary,
      textDecorationLine: "underline",
    } as TextStyle,
    button: {
      width: "100%",
      paddingVertical: theme.spacing.md,
      borderRadius: theme.borderRadius.lg,
      alignItems: "center",
      justifyContent: "center",
      marginTop: theme.spacing.md,
      backgroundColor: theme.colors.primary,
    } as ViewStyle,
    buttonDisabled: {
      backgroundColor: theme.colors.border,
      opacity: 0.5,
    } as ViewStyle,
    buttonContent: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
    } as ViewStyle,
    buttonText: {
      fontSize: theme.typography.fontSize.lg,
      fontWeight: theme.typography.fontWeight.medium,
      letterSpacing: 0.3,
      color: "#000000",
    } as TextStyle,
  });
};
