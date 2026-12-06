/**
 * ModalScrim — the single, canonical obscured backdrop rendered behind
 * full-screen popups (the long-press action menu, the "who reacted" list, …).
 *
 * Extracted so every modal scrim reads IDENTICALLY: there is exactly one place
 * that decides how the backdrop looks per platform, so the two surfaces can
 * never drift apart.
 *   - iOS  → heavy dark BlurView (intensity 100).
 *   - Android → solid 90% black (Android's BlurView is too weak to obscure on
 *     its own, so we back it with an opaque scrim to match iOS's depth).
 *
 * Always pointerEvents="none": the caller layers its own touch target (a
 * Pressable/ScrollView backdrop-close) on top.
 */
import React from "react";
import { Platform, StyleSheet, View } from "react-native";
import Animated, { useAnimatedStyle, type SharedValue } from "react-native-reanimated";
import { BlurView } from "expo-blur";

interface ModalScrimProps {
  /**
   * Optional fade driver (0 → 1), a reanimated shared value (one
   * animation system). When provided the scrim fades with it (the action menu's
   * fade-in). When omitted the scrim is fully opaque and the parent Modal's own
   * animationType handles the fade.
   */
  fade?: SharedValue<number>;
  colorScheme?: "light" | "dark";
}

export function ModalScrim({ fade, colorScheme = "dark" }: ModalScrimProps) {
  const fadeStyle = useAnimatedStyle(() => ({ opacity: fade ? fade.value : 1 }));
  const inner =
    Platform.OS === "ios" ? (
      <BlurView intensity={100} tint={colorScheme} style={StyleSheet.absoluteFill} />
    ) : (
      <View style={[StyleSheet.absoluteFill, styles.androidScrim]} />
    );

  if (fade) {
    return (
      <Animated.View style={[StyleSheet.absoluteFill, fadeStyle]} pointerEvents="none">
        {inner}
      </Animated.View>
    );
  }

  return (
    <View style={StyleSheet.absoluteFill} pointerEvents="none">
      {inner}
    </View>
  );
}

const styles = StyleSheet.create({
  androidScrim: {
    backgroundColor: "rgba(0,0,0,0.90)",
  },
});
