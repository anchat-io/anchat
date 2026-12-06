/**
 * ActionPopupMenu Styles
 */

import { StyleSheet, Platform } from "react-native";
import type { Theme } from "@/ui/theme";

export const createStyles = (
  theme: Theme,
  liquidGlass: boolean = false,
  extraBottomOffset: number = 0,
) => {
  // Popup needs to appear above the FAB
  // FAB sizes: liquidGlass=66, iOS=61, Android=64
  const fabSize = liquidGlass ? 66 : Platform.OS === "android" ? 64 : 61;
  const popupBottom = fabSize + 12 + extraBottomOffset; // 12px gap above FAB + extra offset for native tabs

  return StyleSheet.create({
    overlay: {
      ...StyleSheet.absoluteFill,
      zIndex: 99,
    },
    container: {
      position: "absolute",
      bottom: popupBottom,
      right: 0,
      minWidth: 180,
      zIndex: 100,
    },
    menuGlass: {
      borderRadius: 16,
      overflow: "hidden",
    },
    menuBlur: {
      borderWidth: 1,
      borderColor: "rgba(255, 255, 255, 0.1)",
    },
    menuFallback: {
      borderRadius: 16,
      backgroundColor: "rgba(25, 25, 25, 0.95)",
      borderWidth: 1,
      borderColor: "rgba(255, 255, 255, 0.1)",
      shadowColor: "#000",
      shadowOffset: { width: 0, height: 8 },
      shadowOpacity: 0.3,
      shadowRadius: 16,
      elevation: 16,
    },
    menuContent: {
      paddingVertical: 8,
    },
    actionItem: {
      flexDirection: "row",
      alignItems: "center",
      paddingHorizontal: 16,
      paddingVertical: 14,
      gap: 12,
    },
    actionItemPressed: {
      backgroundColor: "rgba(255, 255, 255, 0.1)",
    },
    actionIcon: {
      width: 24,
      alignItems: "center",
    },
    actionLabel: {
      fontSize: 16,
      fontWeight: "500",
      color: theme.colors.text,
    },
    // The count an action has waiting. Error colour, with the theme's
    // background colour for the digits: never white text on a coloured surface.
    actionBadge: {
      marginLeft: "auto",
      minWidth: 22,
      height: 22,
      borderRadius: 11,
      paddingHorizontal: 6,
      justifyContent: "center",
      alignItems: "center",
      backgroundColor: theme.colors.error,
    },
    actionBadgeText: {
      fontSize: 13,
      fontWeight: "700",
      color: theme.colors.background,
    },
    divider: {
      height: 1,
      backgroundColor: "rgba(255, 255, 255, 0.08)",
      marginHorizontal: 16,
    },
  });
};
