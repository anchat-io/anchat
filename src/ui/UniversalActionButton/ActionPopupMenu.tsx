/**
 * ActionPopupMenu Component
 * Popup menu showing context-specific actions
 */

import React, { useMemo } from "react";
import { View, Text, Pressable, TouchableWithoutFeedback, Platform } from "react-native";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import { BlurView } from "expo-blur";
import { useTheme } from "@/ui/theme";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { createStyles } from "./ActionPopupMenu.styles";
import type { ActionPopupMenuProps } from "./types";
import { badgeText } from "./badge";

export function ActionPopupMenu({
  visible,
  actions,
  onClose,
  liquidGlass = false,
  extraBottomOffset = 0,
}: ActionPopupMenuProps) {
  const { theme } = useTheme();
  const styles = useMemo(
    () => createStyles(theme, liquidGlass, extraBottomOffset),
    [theme, liquidGlass, extraBottomOffset],
  );
  const hasGlassSupport = isLiquidGlassAvailable();

  if (!visible) return null;

  const menuContent = (
    <View style={styles.menuContent}>
      {actions.map((action, index) => (
        <React.Fragment key={action.id}>
          {index > 0 && <View style={styles.divider} />}
          <Pressable
            style={({ pressed }) => [styles.actionItem, pressed && styles.actionItemPressed]}
            onPress={() => {
              action.onPress();
              onClose();
            }}
          >
            <View style={styles.actionIcon}>
              <IconSymbol name={action.icon} size={22} color={theme.colors.text} />
            </View>
            <Text style={styles.actionLabel}>{action.label}</Text>
            {badgeText(action.badge) !== null && (
              <View style={styles.actionBadge}>
                <Text style={styles.actionBadgeText}>{badgeText(action.badge)}</Text>
              </View>
            )}
          </Pressable>
        </React.Fragment>
      ))}
    </View>
  );

  return (
    <>
      {/* Overlay to capture taps outside */}
      <TouchableWithoutFeedback onPress={onClose}>
        <View style={styles.overlay} />
      </TouchableWithoutFeedback>

      {/* Popup menu */}
      <Animated.View
        style={styles.container}
        entering={FadeIn.duration(150).springify()}
        exiting={FadeOut.duration(100)}
      >
        {hasGlassSupport ? (
          <GlassView style={styles.menuGlass} glassEffectStyle="regular">
            {menuContent}
          </GlassView>
        ) : Platform.OS === "ios" ? (
          <BlurView style={[styles.menuGlass, styles.menuBlur]} intensity={80} tint="dark">
            {menuContent}
          </BlurView>
        ) : (
          <View style={styles.menuFallback}>{menuContent}</View>
        )}
      </Animated.View>
    </>
  );
}
