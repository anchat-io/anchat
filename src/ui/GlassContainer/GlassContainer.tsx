/**
 * GlassContainer Component
 * Reusable three-tier wrapper: GlassView (iOS 26+) / BlurView (older iOS) / solid View (Android)
 */

import React from "react";
import { View, Platform, type StyleProp, type ViewStyle } from "react-native";
import { GlassView } from "expo-glass-effect";
import { BlurView } from "expo-blur";
import { hasLiquidGlass } from "@/shared/hooks/useLiquidGlass";

interface GlassContainerProps {
  children: React.ReactNode;
  style?: StyleProp<ViewStyle>;
  /** Glass effect style for iOS 26+ (default: "regular") */
  glassEffectStyle?: "regular";
  /** BlurView intensity for older iOS (default: 80) */
  blurIntensity?: number;
  /** BlurView tint for older iOS (default: "dark") */
  blurTint?: "dark" | "light" | "default";
  /** Background color for Android fallback (default: "rgba(40, 40, 45, 0.95)") */
  androidBackgroundColor?: string;
  /** Additional style applied only to Android fallback */
  androidStyle?: StyleProp<ViewStyle>;
  /** Additional style applied only to GlassView (iOS 26+) */
  glassStyle?: StyleProp<ViewStyle>;
  /** Whether the GlassView is interactive (default: false) */
  isInteractive?: boolean;
}

const hasGlass = hasLiquidGlass();

export function GlassContainer({
  children,
  style,
  glassEffectStyle = "regular",
  blurIntensity = 80,
  blurTint = "dark",
  androidBackgroundColor = "rgba(40, 40, 45, 0.95)",
  androidStyle,
  glassStyle,
  isInteractive = false,
}: GlassContainerProps) {
  if (hasGlass) {
    return (
      <GlassView
        style={[{ overflow: "hidden" as const }, style, glassStyle]}
        glassEffectStyle={glassEffectStyle}
        isInteractive={isInteractive}
      >
        {children}
      </GlassView>
    );
  }

  if (Platform.OS === "ios") {
    return (
      <BlurView
        style={[{ overflow: "hidden" as const }, style]}
        intensity={blurIntensity}
        tint={blurTint}
      >
        {children}
      </BlurView>
    );
  }

  // Android fallback
  return (
    <View style={[{ backgroundColor: androidBackgroundColor }, style, androidStyle]}>
      {children}
    </View>
  );
}
