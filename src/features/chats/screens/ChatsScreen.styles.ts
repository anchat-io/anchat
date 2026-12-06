/**
 * ChatsScreen Styles - Dark theme only
 */

import type { Theme } from "@/ui/theme";
import { StyleSheet } from "react-native";

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    /** Fills what is left of the screen — the loading state's spinner sits in it. */
    flexOne: {
      flex: 1,
    },
    container: {
      flex: 1,
      backgroundColor: theme.colors.background,
    },
    // Groups position - adjust per platform (now at top)
    floatingGroupsContainerAndroid: {
      position: "absolute",
      top: 90,
    },
    floatingGroupsContainerIosLiquid: {
      position: "absolute",
      top: 95,
    },
    floatingGroupsContainerIos: {
      position: "absolute",
      top: 95,
    },
    // Search bar position - adjust per platform (now below groups)
    floatingSearchContainerAndroid: {
      position: "absolute",
      top: 220,
      left: theme.spacing.md,
      right: theme.spacing.md,
      zIndex: 50,
      elevation: 0, // No shadow on Android
    },
    floatingSearchContainerIosLiquid: {
      position: "absolute",
      top: 225,
      left: theme.spacing.md,
      right: theme.spacing.md,
      zIndex: 50,
    },
    floatingSearchContainerIos: {
      position: "absolute",
      top: 225,
      left: theme.spacing.md,
      right: theme.spacing.md,
      zIndex: 50,
    },
    // Glass Orbs container - iOS
    orbsContainerIos: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      zIndex: 40,
      paddingBottom: 0,
    },
    // Glass Orbs container - Android
    orbsContainerAndroid: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      zIndex: 30,
      paddingBottom: 0,
    },
    // Frosted backdrop for pinned chats section — height is inset-derived
    // at the call site (ChatsScreen), never a baked-in status-bar height.
    frostedBackdrop: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
    },
    // Android frosted backdrop
    frostedBackdropFallback: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
    },
    // Dark enough that the blur does not read as a grey slab, light enough that the
    // chats scrolling under the folders and pinned chats still show through, as on iOS.
    //
    // Why not lighter: on GrapheneOS (Pixel) the screen is rebuilt when the app comes
    // back from the background, with the process still alive ("Running main" with a new
    // root tag). After that, the Android blur (expo-blur's dimezis method, pointed at the
    // list's BlurTargetView) paints a flat grey slab instead of blurring, until the next
    // cold start. Under 60% that grey shows. Other Androids (Seeker) keep the blur.
    // Tried without effect: creating the BlurView again on the return to the foreground
    // (the screen is rebuilt anyway, so it never sees that return), and creating it only
    // after the target's first layout. The cause sits in the native blur's link to its
    // target after the activity is recreated; a fix belongs there (or in expo-blur), and
    // this veil can then go lighter.
    androidFrostVeil: {
      backgroundColor: "rgba(0, 0, 0, 0.8)",
    },
    // Bottom fade gradient for pinned section
    pinnedBottomFade: {
      position: "absolute",
      left: 0,
      right: 0,
      bottom: 0,
      height: 2,
    },
    searchContainer: {
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing.sm,
    },
    searchBarWrapper: {
      flex: 1,
    },
    createGroupButtonGlass: {
      width: 52,
      height: 52,
      borderRadius: 26,
      justifyContent: "center",
      alignItems: "center",
    },
    createGroupButtonInner: {
      width: 52,
      height: 52,
      justifyContent: "center",
      alignItems: "center",
    },
    createGroupButtonFallback: {
      width: 52,
      height: 52,
      borderRadius: 26,
      backgroundColor: "rgba(28, 28, 30, 0.9)",
      borderWidth: 1,
      borderColor: "rgba(255, 255, 255, 0.1)",
      justifyContent: "center",
      alignItems: "center",
    },
    scrollView: {
      flex: 1,
    },
    scrollContent: {
      paddingBottom: 100,
    },
    // Content padding - adjust per platform (with groups / without groups)
    scrollContentAndroid: { paddingTop: 230 },
    scrollContentAndroidNoGroups: { paddingTop: 100 },
    scrollContentIosLiquid: { paddingTop: 230 },
    scrollContentIosLiquidNoGroups: { paddingTop: 105 },
    scrollContentIos: { paddingTop: 230 },
    scrollContentIosNoGroups: { paddingTop: 105 },
    sectionTitle: {
      fontSize: theme.typography.fontSize.lg,
      fontWeight: theme.typography.fontWeight.bold as any,
      color: theme.colors.text,
      marginBottom: theme.spacing.md,
      paddingHorizontal: theme.spacing.md,
      marginTop: theme.spacing.sm,
      letterSpacing: theme.typography.letterSpacing.wide,
    },
    // Shadow backdrop from top - iOS (low zIndex so refresh indicator shows)
    headerBackdropIos: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      height: 230,
      zIndex: 5,
    },
    // Shadow backdrop from top - Android
    headerBackdropAndroid: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      height: 230,
      zIndex: 5,
    },
    // Shadow backdrop from top - compact (no pinned orbs) - iOS
    headerBackdropIosCompact: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      height: 130,
      zIndex: 5,
    },
    // Shadow backdrop from top - compact (no pinned orbs) - Android
    headerBackdropAndroidCompact: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      height: 130,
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
    // Refresh indicator overlay
    refreshIndicator: {
      position: "absolute",
      left: 0,
      right: 0,
      alignItems: "center",
      zIndex: 100,
    },
    refreshIndicatorAndroid: {
      top: 235,
    },
    refreshIndicatorIos: {
      top: 240,
    },
    refreshIndicatorIosLiquid: {
      top: 240,
    },
    refreshIndicatorNoGroupsAndroid: {
      top: 110,
    },
    refreshIndicatorNoGroupsIos: {
      top: 115,
    },
    refreshIndicatorNoGroupsIosLiquid: {
      top: 115,
    },
    // Search bar styles
    emptyContainer: {
      // flex:1 + center → block sits in the true vertical center of the space
      // the FlatList gives it (flexGrow:1 when empty). No extra paddingTop —
      // that pushed it too low; centering alone is correct.
      flex: 1,
      justifyContent: "center",
      alignItems: "center",
      padding: 24,
    },
    emptyIconCircle: {
      width: 76,
      height: 76,
      borderRadius: 38,
      backgroundColor: theme.colors.primary + "1A",
      alignItems: "center",
      justifyContent: "center",
      marginBottom: 18,
    },
    emptyTitle: {
      fontSize: 18,
      fontWeight: "700",
      color: theme.colors.text,
      marginBottom: 6,
    },
    emptySubtitle: {
      fontSize: 14,
      lineHeight: 20,
      color: theme.colors.textSecondary,
      textAlign: "center",
      maxWidth: 280,
      marginBottom: 24,
    },
    emptyActions: {
      width: "100%",
      maxWidth: 320,
      gap: 12,
    },
    emptyButtonPrimary: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 8,
      backgroundColor: theme.colors.primary,
      paddingVertical: 14,
      borderRadius: 14,
    },
    emptyButtonPrimaryText: {
      fontSize: 15,
      fontWeight: "600",
      color: theme.colors.background,
    },
    emptyButtonSecondary: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 8,
      paddingVertical: 14,
      borderRadius: 14,
      borderWidth: 1,
      borderColor: theme.colors.primary + "55",
    },
    emptyButtonSecondaryText: {
      fontSize: 15,
      fontWeight: "600",
      color: theme.colors.primary,
    },
  });
