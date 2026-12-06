/**
 * Simple Auth Header
 * Positioned absolute at the top of auth screens
 * Displays back button on left and title in center
 * Uses glass morphism effect
 */

import { useTheme } from "@/ui/theme";
import { IconSymbol } from "@/ui/IconSymbol";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import React, { useMemo } from "react";
import { Text, TouchableOpacity, View } from "react-native";
import { createStyles } from "./SimpleAuthHeader.styles";

interface SimpleAuthHeaderProps {
  title: string;
  onBackPress?: () => void;
  showBack?: boolean;
}

export function SimpleAuthHeader({ title, onBackPress, showBack = true }: SimpleAuthHeaderProps) {
  const { theme } = useTheme();
  const hasGlassSupport = isLiquidGlassAvailable();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const headerContent = (
    <View style={styles.headerContent}>
      {showBack && onBackPress && (
        <GlassView glassEffectStyle="regular" isInteractive style={styles.backButton}>
          <TouchableOpacity onPress={onBackPress}>
            <IconSymbol name="chevron.left" size={24} color={theme.colors.text} />
          </TouchableOpacity>
        </GlassView>
      )}
      <GlassView
        glassEffectStyle="regular"
        isInteractive
        style={[styles.glassContent, (!showBack || !onBackPress) && { marginLeft: 0, flex: 1 }]}
      >
        <Text style={styles.title} numberOfLines={1}>
          {title}
        </Text>
      </GlassView>
    </View>
  );

  return <View style={styles.header}>{headerContent}</View>;
}
