import type { Theme } from "@/ui/theme";
import { ImageStyle, StyleSheet, TextStyle, ViewStyle } from "react-native";

export const createStyles = (theme: Theme) => {
  return StyleSheet.create({
    container: {
      backgroundColor: theme.colors.background,
      minHeight: "100%",
    } as ViewStyle,
    scrollView: {
      flex: 1,
    } as ViewStyle,
    content: {
      width: "100%",
      minHeight: "100%",
    } as ViewStyle,
    topLeftLogo: {
      position: "absolute",
      top: theme.spacing.xl,
      left: 0,
      zIndex: 10,
      width: "100%",
      height: 120,
      display: "flex",
      justifyContent: "center",
      alignItems: "center",
      borderRadius: 12,
    } as ViewStyle,
    topLogo: {
      width: "100%",
      height: "100%",
      maxWidth: 150,
      resizeMode: "contain",
    } as ImageStyle,
    logo: {
      width: 300,
      height: 300,
    } as ImageStyle,
    taglineContainer: {
      alignItems: "center",
    } as ViewStyle,
    tagline: {
      fontSize: theme.typography.fontSize.xl,
      fontWeight: theme.typography.fontWeight.bold,
      textAlign: "center",
      letterSpacing: 0.3,
      color: theme.colors.primary,
    } as TextStyle,
    subtitle: {
      fontSize: theme.typography.fontSize.md,
      fontWeight: theme.typography.fontWeight.medium,
      textAlign: "center",
      marginTop: theme.spacing.sm,
      letterSpacing: 0.3,
      color: theme.colors.textSecondary,
    } as TextStyle,
    errorContainer: {
      width: "100%",
      flexDirection: "row",
      alignItems: "flex-start",
      paddingHorizontal: theme.spacing.md,
      paddingVertical: theme.spacing.sm,
      borderLeftWidth: 4,
      borderRadius: theme.borderRadius.md,
      marginBottom: theme.spacing.lg,
      backgroundColor: "rgba(255, 59, 48, 0.15)",
      borderLeftColor: theme.colors.primary,
    } as ViewStyle,
    errorIcon: {
      fontSize: 18,
      marginRight: theme.spacing.sm,
      marginTop: 2,
    } as TextStyle,
    errorText: {
      fontSize: theme.typography.fontSize.sm,
      fontWeight: theme.typography.fontWeight.medium,
      flex: 1,
      lineHeight: 18,
      color: theme.colors.primary,
    } as TextStyle,
    title: {
      fontSize: theme.typography.fontSize.xxl,
      fontWeight: theme.typography.fontWeight.bold,
      marginBottom: theme.spacing.sm,
      textAlign: "center",
      letterSpacing: -0.5,
      color: theme.colors.text,
    } as TextStyle,
    stepContent: {
      width: "100%",
      height: "100%",
    } as ViewStyle,
    errorBanner: {
      width: "100%",
      paddingHorizontal: 16,
      paddingVertical: 12,
      marginBottom: 12,
      borderRadius: 12,
      backgroundColor: theme.colors.surface,
      borderWidth: 1,
      borderColor: theme.colors.error,
    } as ViewStyle,
    errorBannerText: {
      color: theme.colors.error,
      fontSize: 14,
      fontWeight: "500",
      textAlign: "center",
    } as TextStyle,
  });
};
