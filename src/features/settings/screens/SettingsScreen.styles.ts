/**
 * SettingsScreen Styles - Dark theme only
 */

import { StyleSheet } from "react-native";
import type { Theme } from "@/ui/theme";

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: theme.colors.background,
    },
    scrollView: {
      flex: 1,
    },
    scrollContent: {
      paddingBottom: 140,
      paddingTop: 100,
    },
    // The own profile's cover starts at the top of the screen, under the bar.
    scrollContentUnderCover: {
      paddingTop: 0,
    },
    section: {
      paddingHorizontal: theme.spacing.md,
      paddingTop: 36,
    },
    // Tighter top gap — used for the Premium/subscription section so it sits
    // closer to the About row above it (not a full 36px section break).
    sectionTightTop: {
      paddingTop: 12,
    },
    sectionTitle: {
      fontSize: theme.typography.fontSize.xs,
      fontWeight: "800" as const,
      letterSpacing: 1.5,
      marginBottom: 16,
      textTransform: "uppercase" as const,
      opacity: 0.6,
      paddingLeft: 4,
      color: theme.colors.textSecondary,
    },
    // Action buttons - monochrome red, increasing bg intensity
    logoutButton: {
      marginTop: 6,
      paddingVertical: 14,
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: "rgba(255, 149, 0, 0.20)",
      borderRadius: theme.borderRadius.md,
    },
    logoutButtonText: {
      fontSize: 15,
      fontWeight: "600" as const,
      color: "#FF9500",
    },
    dangerButton: {
      marginTop: 6,
      paddingVertical: 14,
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: "rgba(255, 59, 48, 0.15)",
      borderRadius: theme.borderRadius.md,
    },
    dangerButtonText: {
      fontSize: 15,
      fontWeight: "600" as const,
      color: "#FF3B30",
    },
    vanishButton: {
      marginTop: 16,
      paddingVertical: 14,
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: "rgba(255, 59, 48, 0.25)",
      borderRadius: theme.borderRadius.md,
    },
    vanishButtonText: {
      fontSize: 15,
      fontWeight: "600" as const,
      color: "#FF3B30",
    },
    tierBackdrop: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
    },
    // Shadow backdrops
    headerBackdropIos: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      height: 110,
      zIndex: 5,
    },
    headerBackdropAndroid: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      height: 110,
      zIndex: 5,
    },
    footerBackdropIos: {
      position: "absolute",
      bottom: 0,
      left: 0,
      right: 0,
      height: 100,
      zIndex: 5,
    },
    footerBackdropAndroid: {
      position: "absolute",
      bottom: 0,
      left: 0,
      right: 0,
      height: 100,
      zIndex: 5,
    },
  });
