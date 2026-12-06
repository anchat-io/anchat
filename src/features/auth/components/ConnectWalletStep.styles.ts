import { StyleSheet, ViewStyle, TextStyle, ImageStyle } from "react-native";
import type { Theme } from "@/ui/theme";

export const createStyles = (theme: Theme) => {
  const primaryColor = theme.colors.primary;

  // Helper to create rgba from hex color
  const hexToRgba = (hex: string, alpha: number) => {
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  };

  return StyleSheet.create({
    logoContainer: {
      alignItems: "center",
    } as ViewStyle,
    container: {
      flex: 1,
      backgroundColor: theme.colors.background,
    } as ViewStyle,
    content: {
      flexGrow: 1,
      paddingHorizontal: theme.spacing.md,
      paddingVertical: theme.spacing.lg,
      justifyContent: "center",
    } as ViewStyle,
    decorativeCircle: {
      position: "absolute",
      top: -80,
      right: -60,
      width: 300,
      height: 300,
      borderRadius: 150,
      backgroundColor: "#00ced1",
    } as ViewStyle,
    walletOptionsContainer: {
      marginBottom: theme.spacing.lg,
      gap: theme.spacing.md,
    } as ViewStyle,
    walletTitle: {
      fontSize: theme.typography.fontSize.lg,
      fontWeight: theme.typography.fontWeight.bold,
      textAlign: "center",
      color: theme.colors.text,
      marginBottom: theme.spacing.sm,
    } as TextStyle,
    cryptoButtonsGrid: {
      flexDirection: "row",
      justifyContent: "space-around",
      alignItems: "flex-start",
      gap: theme.spacing.md,
    } as ViewStyle,
    cryptoButtonContainer: {
      flex: 1,
      maxWidth: 140,
    } as ViewStyle,
    cryptoButton: {
      alignItems: "center",
      justifyContent: "center",
      paddingVertical: theme.spacing.md,
      paddingHorizontal: theme.spacing.sm,
      borderRadius: theme.borderRadius.md,
      backgroundColor: "transparent",
      borderWidth: 1,
      borderColor: "rgba(255, 255, 255, 0.2)",
      gap: theme.spacing.xs,
    } as ViewStyle,
    cryptoButtonDisabled: {
      opacity: 0.6,
    } as ViewStyle,
    cryptoButtonComingSoon: {
      opacity: 0.7,
    } as ViewStyle,
    cryptoIconWrapper: {
      width: 40,
      height: 40,
      borderRadius: theme.borderRadius.sm,
      alignItems: "center",
      justifyContent: "center",
    } as ViewStyle,
    cryptoLabel: {
      fontSize: theme.typography.fontSize.sm,
      fontWeight: theme.typography.fontWeight.bold,
      textAlign: "center",
      color: theme.colors.text,
    } as TextStyle,
    comingSoonBadge: {
      position: "absolute",
      top: -8,
      right: -8,
      backgroundColor: theme.colors.background,
      paddingVertical: 2,
      paddingHorizontal: 6,
      borderRadius: 10,
    } as ViewStyle,
    comingSoonBadgeText: {
      fontSize: 10,
      fontWeight: theme.typography.fontWeight.bold,
      color: "#fff",
    } as TextStyle,
    walletButtonContainer: {
      width: "100%",
      borderRadius: theme.borderRadius.lg,
      overflow: "hidden",
      shadowColor: "#000",
      shadowOffset: { width: 0, height: 6 },
      shadowOpacity: 0.08,
      shadowRadius: 16,
      elevation: 4,
    } as ViewStyle,
    blurContainer: {
      borderRadius: theme.borderRadius.lg,
    } as ViewStyle,
    walletButton: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      paddingVertical: theme.spacing.lg,
      paddingHorizontal: theme.spacing.md,
      borderWidth: 1,
      borderRadius: theme.borderRadius.lg,
      gap: theme.spacing.sm,
    } as ViewStyle,
    walletButtonPrimary: {
      backgroundColor: hexToRgba(primaryColor, 0.08),
      borderColor: hexToRgba(primaryColor, 0.25),
    } as ViewStyle,
    walletButtonPrimaryFallback: {
      backgroundColor: hexToRgba(primaryColor, 0.1),
      borderColor: hexToRgba(primaryColor, 0.2),
    } as ViewStyle,
    walletButtonSecondary: {
      backgroundColor: "rgba(255, 255, 255, 0.08)",
      borderColor: "rgba(255, 255, 255, 0.1)",
    } as ViewStyle,
    walletButtonDisabled: {
      opacity: 0.5,
    } as ViewStyle,
    iconContainer: {
      width: 48,
      height: 48,
      borderRadius: theme.borderRadius.md,
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: "rgba(255, 255, 255, 0.1)",
      flexShrink: 0,
    } as ViewStyle,
    iconContainerPrimary: {
      backgroundColor: hexToRgba(primaryColor, 0.15),
    } as ViewStyle,
    iconContainerPhantom: {
      borderRadius: theme.borderRadius.sm,
      overflow: "hidden",
    } as ViewStyle,
    logoImageEth: {
      width: 32,
      height: 32,
    } as ImageStyle,
    logoImagePhantom: {
      width: "100%",
      height: "100%",
      borderRadius: theme.borderRadius.sm,
    } as ImageStyle,
    labelContainer: {
      flex: 1,
      gap: 2,
    } as ViewStyle,
    walletLabel: {
      fontSize: theme.typography.fontSize.lg,
      fontWeight: theme.typography.fontWeight.bold,
      lineHeight: 22,
      color: theme.colors.text,
    } as TextStyle,
    walletDescription: {
      fontSize: theme.typography.fontSize.xs,
      fontWeight: theme.typography.fontWeight.normal,
      lineHeight: 16,
      color: theme.colors.textSecondary,
    } as TextStyle,
    arrow: {
      fontSize: theme.typography.fontSize.lg,
      color: hexToRgba(primaryColor, 0.6),
      fontWeight: theme.typography.fontWeight.medium,
      flexShrink: 0,
    } as TextStyle,
    dividerContainer: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      marginVertical: theme.spacing.md,
      gap: theme.spacing.md,
    } as ViewStyle,
    divider: {
      flex: 1,
      height: 1,
      backgroundColor: "rgba(255, 255, 255, 0.25)",
    } as ViewStyle,
    dividerText: {
      fontSize: theme.typography.fontSize.xs,
      fontWeight: theme.typography.fontWeight.medium,
      paddingHorizontal: theme.spacing.sm,
      color: theme.colors.textSecondary,
    } as TextStyle,
    loadingContainer: {
      alignItems: "center",
      marginVertical: theme.spacing.xl,
      gap: theme.spacing.md,
    } as ViewStyle,
    loadingSpinner: {
      paddingVertical: theme.spacing.sm,
    } as ViewStyle,
    loadingText: {
      fontSize: theme.typography.fontSize.md,
      fontWeight: theme.typography.fontWeight.medium,
      marginTop: theme.spacing.sm,
      color: theme.colors.text,
    } as TextStyle,
    loadingSubtext: {
      fontSize: theme.typography.fontSize.sm,
      fontWeight: theme.typography.fontWeight.normal,
      marginTop: theme.spacing.xs,
      color: theme.colors.textSecondary,
    } as TextStyle,
    errorContainer: {
      paddingVertical: theme.spacing.sm,
      paddingHorizontal: theme.spacing.md,
      marginBottom: theme.spacing.lg,
      alignItems: "center",
    } as ViewStyle,
    errorText: {
      fontSize: theme.typography.fontSize.sm,
      fontWeight: theme.typography.fontWeight.medium,
      lineHeight: 20,
      textAlign: "center",
      color: "rgba(255, 120, 120, 1)",
    } as TextStyle,
    infoSection: {
      marginTop: theme.spacing.md,
      paddingHorizontal: theme.spacing.sm,
      paddingVertical: theme.spacing.md,
    } as ViewStyle,
    infoTitle: {
      fontSize: theme.typography.fontSize.sm,
      fontWeight: theme.typography.fontWeight.bold,
      marginBottom: 6,
      textAlign: "center",
      color: theme.colors.text,
    } as TextStyle,
    infoText: {
      fontSize: theme.typography.fontSize.sm,
      fontWeight: theme.typography.fontWeight.normal,
      textAlign: "center",
      lineHeight: 18,
      color: theme.colors.textSecondary,
    } as TextStyle,
    migrationContainer: {
      marginBottom: theme.spacing.xl,
      gap: theme.spacing.md,
    } as ViewStyle,
    adminBadge: {
      paddingVertical: theme.spacing.sm,
      paddingHorizontal: theme.spacing.md,
      borderRadius: theme.borderRadius.md,
      alignItems: "center",
      borderWidth: 1,
      borderColor: "rgba(255, 215, 0, 0.3)",
      backgroundColor: "rgba(255, 215, 0, 0.1)",
    } as ViewStyle,
    adminBadgeText: {
      fontSize: theme.typography.fontSize.md,
      fontWeight: theme.typography.fontWeight.bold,
      color: "rgba(255, 215, 0, 1)",
    } as TextStyle,
    migrationButton: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      paddingVertical: theme.spacing.lg,
      paddingHorizontal: theme.spacing.lg,
      borderRadius: theme.borderRadius.lg,
      gap: theme.spacing.sm,
      shadowColor: "#000",
      shadowOffset: { width: 0, height: 4 },
      shadowOpacity: 0.2,
      shadowRadius: 8,
      elevation: 4,
      backgroundColor: theme.colors.primary,
    } as ViewStyle,
    migrationButtonDisabled: {
      backgroundColor: theme.colors.textSecondary,
      opacity: 0.6,
    } as ViewStyle,
    migrationButtonIcon: {
      fontSize: theme.typography.fontSize.lg,
    } as TextStyle,
    migrationButtonText: {
      fontSize: theme.typography.fontSize.lg,
      fontWeight: theme.typography.fontWeight.bold,
      color: "#000000",
    } as TextStyle,
    migrationNote: {
      fontSize: theme.typography.fontSize.sm,
      fontWeight: theme.typography.fontWeight.normal,
      textAlign: "center",
      lineHeight: 18,
      paddingHorizontal: theme.spacing.sm,
      color: theme.colors.textSecondary,
    } as TextStyle,
    continueButton: {
      paddingVertical: theme.spacing.md,
      paddingHorizontal: theme.spacing.lg,
      borderRadius: theme.borderRadius.md,
      borderWidth: 1,
      alignItems: "center",
      shadowColor: "#000",
      shadowOffset: { width: 0, height: 2 },
      shadowOpacity: 0.1,
      shadowRadius: 4,
      elevation: 2,
      backgroundColor: "rgba(255, 255, 255, 0.08)",
      borderColor: "rgba(255, 255, 255, 0.15)",
    } as ViewStyle,
    continueButtonDisabled: {
      opacity: 0.5,
    } as ViewStyle,
    continueButtonText: {
      fontSize: theme.typography.fontSize.md,
      fontWeight: theme.typography.fontWeight.medium,
      color: theme.colors.text,
    } as TextStyle,
    infoTextLink: {
      color: "#FFFFFF",
      textDecorationLine: "underline",
    } as TextStyle,
    createWalletButtonContainer: {} as ViewStyle,
    createWalletButton: {
      paddingVertical: theme.spacing.md,
      paddingHorizontal: theme.spacing.lg,
      borderRadius: theme.borderRadius.md,
      borderWidth: 1,
      backgroundColor: "rgba(255, 255, 255, 0.10)",
      alignItems: "center",
      flexDirection: "row",
      justifyContent: "center",
      gap: theme.spacing.sm,
    } as ViewStyle,
    createWalletButtonText: {
      fontSize: theme.typography.fontSize.md,
      fontWeight: theme.typography.fontWeight.bold,
      color: theme.colors.text,
    } as TextStyle,
    createWalletButtonDisabled: {
      opacity: 0.6,
    } as ViewStyle,
  });
};
