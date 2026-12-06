/**
 * FriendsScreen Styles
 */

import { StyleSheet } from "react-native";
import type { Theme } from "@/ui/theme";

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: theme.colors.background,
    },
    floatingSearchContainer: {
      position: "absolute",
      top: 100, // Below GlassHeader
      left: theme.spacing.md,
      right: theme.spacing.md,
      zIndex: 50,
    },
    glassPanel: {
      borderRadius: 26,
    },
    fallbackPanel: {
      borderRadius: 26,
      backgroundColor: "rgba(28, 28, 30, 0.9)",
      borderWidth: 1,
      borderColor: "rgba(255, 255, 255, 0.1)",
    },
    addButtonGlass: {
      width: 52,
      height: 52,
      borderRadius: 26,
      justifyContent: "center",
      alignItems: "center",
    },
    addButtonInner: {
      width: 52,
      height: 52,
      justifyContent: "center",
      alignItems: "center",
    },
    addButtonFallback: {
      width: 52,
      height: 52,
      borderRadius: 26,
      backgroundColor: "rgba(28, 28, 30, 0.9)",
      borderWidth: 1,
      borderColor: "rgba(255, 255, 255, 0.1)",
      justifyContent: "center",
      alignItems: "center",
    },
    searchContainer: {
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing.sm,
    },
    searchBarWrapper: {
      flex: 1,
    },
    // Shadow backdrop from top - iOS
    headerBackdropIos: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      height: 110,
      zIndex: 5,
    },
    // Shadow backdrop from top - Android
    headerBackdropAndroid: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      height: 110,
      zIndex: 5,
    },
    // Shadow backdrop from bottom - iOS
    footerBackdropIos: {
      position: "absolute",
      bottom: 0,
      left: 0,
      right: 0,
      height: 100,
      zIndex: 5,
    },
    // Shadow backdrop from bottom - Android
    footerBackdropAndroid: {
      position: "absolute",
      bottom: 0,
      left: 0,
      right: 0,
      height: 100,
      zIndex: 5,
    },
    // Search bar styles
  });
