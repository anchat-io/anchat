/**
 * CallsScreen Styles
 */

import { StyleSheet, Platform } from "react-native";
import type { Theme } from "@/ui/theme";

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: theme.colors.background,
    },
    content: {
      flex: 1,
    },
    scrollView: {
      flex: 1,
    },
    scrollContent: {
      paddingTop: Platform.OS === "android" ? 110 : 110,
      paddingBottom: 120,
    },
    emptyScrollContent: {
      flexGrow: 1,
    },
    emptyContainer: {
      flex: 1,
      justifyContent: "center",
      alignItems: "center",
      paddingHorizontal: 32,
    },
    emptyIcon: {
      marginBottom: 16,
      opacity: 0.5,
    },
    emptyText: {
      fontSize: 16,
      color: theme.colors.textSecondary,
      textAlign: "center",
    },
    // Call item styles
    callItem: {
      flexDirection: "row",
      alignItems: "center",
      paddingVertical: theme.spacing.sm,
      marginHorizontal: theme.spacing.md,
      marginBottom: 0,
    },
    avatarContainer: {
      position: "relative",
    },
    callTypeBadge: {
      position: "absolute",
      bottom: -2,
      right: -2,
      width: 18,
      height: 18,
      borderRadius: 9,
      backgroundColor: theme.colors.surface,
      justifyContent: "center",
      alignItems: "center",
      borderWidth: 2,
      borderColor: theme.colors.background,
    },
    callInfo: {
      flex: 1,
      marginLeft: theme.spacing.md,
      marginRight: theme.spacing.sm,
    },
    callHeader: {
      flexDirection: "row",
      alignItems: "center",
      marginBottom: 2,
    },
    callName: {
      fontSize: theme.typography.fontSize.md,
      fontWeight: theme.typography.fontWeight.semibold as any,
      color: theme.colors.text,
      letterSpacing: theme.typography.letterSpacing.tight,
    },
    callNameMissed: {
      color: "#FF3B30",
    },
    callMeta: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
    },
    callDirection: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
    },
    callMetaText: {
      fontSize: theme.typography.fontSize.sm,
      color: theme.colors.textSecondary,
      opacity: 0.85,
    },
    // Where the history is kept: under the list, and in the empty state.
    localNote: {
      textAlign: "center",
      paddingHorizontal: theme.spacing.md,
      paddingTop: 16,
    },
    localNoteLead: {
      fontWeight: "600",
    },
    callRight: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
    },
    callTimestampCol: {
      alignItems: "flex-end",
    },
    callTimestamp: {
      fontSize: theme.typography.fontSize.xs,
      color: theme.colors.textSecondary,
      opacity: 0.8,
    },
    callTimeSubtext: {
      fontSize: 11,
      color: theme.colors.textSecondary,
      opacity: 0.55,
      marginTop: 2,
    },
    callButton: {
      width: 38,
      height: 38,
      borderRadius: 19,
      backgroundColor: "rgba(78, 205, 196, 0.12)",
      justifyContent: "center",
      alignItems: "center",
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
  });
