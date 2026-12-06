/**
 * UserAvatar Styles
 */

import { StyleSheet } from "react-native";
import type { Theme } from "@/ui/theme";

export type AvatarSize = "small" | "medium" | "large" | "xlarge" | number;

const sizeMap: Record<string, number> = {
  small: 32,
  medium: 48,
  large: 64,
  xlarge: 86,
};

const fontSizeMap: Record<string, number> = {
  small: 12,
  medium: 16,
  large: 24,
  xlarge: 36,
};

const badgeSizeMap: Record<string, number> = {
  small: 8,
  medium: 12,
  large: 14,
  xlarge: 18,
};

export const createStyles = (
  theme: Theme,
  size: AvatarSize,
  variant: "circular" | "rounded" = "circular",
) => {
  let avatarSize: number;
  let fontSize: number;
  let badgeSize: number;

  if (typeof size === "number") {
    avatarSize = size;
    fontSize = size * 0.4;
    badgeSize = size * 0.22; // Increased for better visibility
  } else {
    avatarSize = sizeMap[size];
    fontSize = fontSizeMap[size];
    badgeSize = badgeSizeMap[size];
  }

  // Calculate border radius based on variant
  const borderRadius = variant === "rounded" ? 10 : avatarSize / 2;

  return StyleSheet.create({
    container: {
      position: "relative",
      width: avatarSize,
      height: avatarSize,
    },
    image: {
      width: avatarSize,
      height: avatarSize,
      borderRadius: borderRadius,
      backgroundColor: theme.colors.surface,
    },
    placeholder: {
      width: avatarSize,
      height: avatarSize,
      borderRadius: borderRadius,
      justifyContent: "center",
      alignItems: "center",
    },
    initials: {
      color: "#FFFFFF",
      fontSize: fontSize,
      fontWeight: "600",
    },
    badge: {
      position: "absolute",
      bottom: avatarSize * 0.02,
      right: avatarSize * 0.02,
      width: badgeSize,
      height: badgeSize,
      borderRadius: badgeSize / 2,
      backgroundColor: theme.colors.success,
      borderWidth: avatarSize > 100 ? 3 : 2,
      borderColor: theme.colors.background,
      zIndex: 10,
    },
    mutedBadge: {
      position: "absolute",
      top: -2,
      right: -2,
      width: badgeSize + 4,
      height: badgeSize + 4,
      borderRadius: (badgeSize + 4) / 2,
      backgroundColor: theme.colors.surface,
      borderWidth: 1.5,
      borderColor: theme.colors.textSecondary,
      justifyContent: "center",
      alignItems: "center",
      zIndex: 10,
    },
  });
};
