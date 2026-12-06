/**
 * UniversalActionButton Component
 * FAB that shows context-specific actions based on active screen
 */

import React, { useState, useMemo, useCallback, useEffect } from "react";
import { Pressable, View, Text, Platform } from "react-native";
import { usePathname } from "expo-router";
import Animated, { useSharedValue, useAnimatedStyle, withTiming } from "react-native-reanimated";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import { BlurView } from "expo-blur";
import * as Haptics from "expo-haptics";
import { useTheme } from "@/ui/theme";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { createStyles } from "./UniversalActionButton.styles";
import { ActionPopupMenu } from "./ActionPopupMenu";
import type { UniversalActionButtonProps } from "./types";
import { actionsBadgeText } from "./badge";

export function UniversalActionButton({
  activeScreen,
  actions,
  inline = false,
  liquidGlass = false,
  bottomInset,
}: UniversalActionButtonProps) {
  const { theme } = useTheme();
  const styles = useMemo(
    () => createStyles(theme, inline, liquidGlass, bottomInset),
    [theme, inline, liquidGlass, bottomInset],
  );
  const hasGlassSupport = isLiquidGlassAvailable();

  const [isOpen, setIsOpen] = useState(false);
  const rotation = useSharedValue(0);
  const pathname = usePathname();

  // Auto-close the popup on ANY navigation change (tab switch OR route push).
  useEffect(() => {
    if (isOpen) {
      setIsOpen(false);
      rotation.value = withTiming(0, { duration: 200 });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeScreen, pathname]);

  const currentActions = actions[activeScreen] || [];
  // Derived from the actions on every render: it follows whatever their counts
  // follow, and holds nothing of its own.
  const badge = actionsBadgeText(currentActions);

  const handlePress = useCallback(() => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    const newState = !isOpen;
    setIsOpen(newState);
    rotation.value = withTiming(newState ? 45 : 0, { duration: 200 });
  }, [isOpen, rotation]);

  const handleClose = useCallback(() => {
    setIsOpen(false);
    rotation.value = withTiming(0, { duration: 200 });
  }, [rotation]);

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${rotation.value}deg` }],
  }));

  // Icon size: bigger on Android for better visibility
  const iconSize = Platform.OS === "android" ? 32 : 26;

  const fabContent = (
    <Animated.View style={[styles.fabInner, animatedStyle]}>
      <IconSymbol name="plus" size={iconSize} color={theme.colors.text} />
    </Animated.View>
  );

  return (
    <View style={styles.wrapper}>
      {/* Popup Menu */}
      <ActionPopupMenu
        visible={isOpen}
        actions={currentActions}
        onClose={handleClose}
        liquidGlass={liquidGlass}
        extraBottomOffset={bottomInset ? bottomInset - 8 : 0}
      />

      {/* FAB - platform-specific styling to match tab bar */}
      {hasGlassSupport ? (
        // iOS 26+ liquid glass
        <GlassView
          style={[styles.fabContainer, styles.fabGlass]}
          glassEffectStyle="regular"
          isInteractive
        >
          <Pressable style={styles.fabInner} onPress={handlePress}>
            {fabContent}
          </Pressable>
        </GlassView>
      ) : Platform.OS === "ios" ? (
        // iOS older - blur
        <BlurView style={[styles.fabContainer, styles.fabGlass]} intensity={80} tint="dark">
          <Pressable style={styles.fabInner} onPress={handlePress}>
            {fabContent}
          </Pressable>
        </BlurView>
      ) : (
        // Android - solid dark
        <Pressable style={[styles.fabContainer, styles.fabFallback]} onPress={handlePress}>
          {fabContent}
        </Pressable>
      )}

      {badge !== null && (
        <View style={styles.badge} pointerEvents="none" accessibilityLabel={`${badge} waiting`}>
          <Text style={styles.badgeText}>{badge}</Text>
        </View>
      )}
    </View>
  );
}
