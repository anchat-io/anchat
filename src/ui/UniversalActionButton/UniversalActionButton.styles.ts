/**
 * UniversalActionButton Styles
 */

import { StyleSheet, Platform } from "react-native";
import { isLiquidGlassAvailable } from "expo-glass-effect";
import type { Theme } from "@/ui/theme";

export const createStyles = (
  theme: Theme,
  inline: boolean = false,
  liquidGlass: boolean = false,
  bottomInset?: number,
) => {
  // Size - consistent across all platforms for side-by-side layout
  // Match the tab bar height for visual consistency
  const fabSize = inline ? 60 : liquidGlass ? 64 : Platform.OS === "android" ? 64 : 61;
  const fabRadius = fabSize / 2;

  // Positioning
  const getPosition = () => {
    if (inline) {
      // Inline mode: no absolute positioning, just sizing
      return {};
    }
    if (liquidGlass) {
      return {
        position: "absolute" as const,
        bottom: bottomInset ?? 8,
        right: 12,
        zIndex: 100,
      };
    }
    return {
      position: "absolute" as const,
      bottom: Platform.OS === "ios" ? 28 : 32,
      right: 16,
      zIndex: 100,
    };
  };

  return StyleSheet.create({
    wrapper: getPosition(),
    fabContainer: {
      elevation: 5,
    },
    fabGlass: {
      width: fabSize,
      height: fabSize,
      borderRadius: fabRadius,
      overflow: "hidden",
    },
    fabInner: {
      width: "100%",
      height: "100%",
      justifyContent: "center",
      alignItems: "center",
    },
    // Over the button's top-right corner, outside the clipped circle.
    // Error colour, theme background for the digits: no white text on colour.
    badge: {
      position: "absolute",
      top: -2,
      right: -2,
      minWidth: 22,
      height: 22,
      borderRadius: 11,
      paddingHorizontal: 6,
      justifyContent: "center",
      alignItems: "center",
      backgroundColor: theme.colors.error,
      zIndex: 2,
    },
    badgeText: {
      fontSize: 13,
      fontWeight: "700",
      color: theme.colors.background,
    },
    fabFallback: {
      width: fabSize,
      height: fabSize,
      borderRadius: fabRadius,
      // Match tab bar style for Android
      backgroundColor: "rgba(25, 25, 25, 0.95)",
      justifyContent: "center",
      alignItems: "center",
      ...(Platform.OS === "android"
        ? { elevation: 8 }
        : {
            shadowColor: "#000",
            shadowOffset: { width: 0, height: 2 },
            shadowOpacity: 0.2,
            shadowRadius: 8,
          }),
    },
  });
};
