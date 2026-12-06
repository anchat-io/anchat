/**
 * SelectionActionBar Component
 *
 * Floating action bar shown during message multi-select mode.
 * Displays selected count and delete action button.
 */

import { IconSymbol } from "@/ui/IconSymbol";
import { useTheme } from "@/ui/theme";
import { BlurView } from "expo-blur";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import React from "react";
import { Text, TouchableOpacity, View } from "react-native";
import { Spinner } from "@/ui/motion";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Animated, { FadeInDown, FadeOutDown } from "react-native-reanimated";
import { styles } from "./SelectionActionBar.styles";

interface SelectionActionBarProps {
  selectedCount: number;
  totalCount: number;
  onDelete: () => void;
  onCancel: () => void;
  onSelectAll: () => void;
  isDeleting?: boolean;
}

const hasGlassSupport = isLiquidGlassAvailable();

export function SelectionActionBar({
  selectedCount,
  totalCount,
  onDelete,
  onCancel,
  onSelectAll,
  isDeleting = false,
}: SelectionActionBarProps) {
  const allSelected = selectedCount === totalCount && totalCount > 0;
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();

  const content = (
    <View style={styles.contentContainer}>
      {/* Cancel button */}
      <TouchableOpacity
        style={styles.cancelButton}
        onPress={onCancel}
        activeOpacity={0.7}
        disabled={isDeleting}
      >
        <Text style={[styles.cancelText, { color: theme.colors.text }]}>Cancel</Text>
      </TouchableOpacity>

      {/* Selected count and All button */}
      <View style={styles.countContainer}>
        <Text style={[styles.countText, { color: theme.colors.text }]}>
          {selectedCount} selected
        </Text>
        {!allSelected && totalCount > 0 && (
          <TouchableOpacity
            style={styles.selectAllButton}
            onPress={onSelectAll}
            activeOpacity={0.7}
            disabled={isDeleting}
          >
            <Text style={[styles.selectAllText, { color: theme.colors.primary }]}>All</Text>
          </TouchableOpacity>
        )}
      </View>

      {/* Delete button */}
      <TouchableOpacity
        style={[styles.deleteButton, isDeleting && styles.deleteButtonDisabled]}
        onPress={onDelete}
        activeOpacity={0.7}
        disabled={isDeleting || selectedCount === 0}
      >
        {isDeleting ? (
          <Spinner size={20} tone="muted" />
        ) : (
          <>
            <IconSymbol name="trash" size={20} color="#FF3B30" />
            <Text style={styles.deleteText}>Delete</Text>
          </>
        )}
      </TouchableOpacity>
    </View>
  );

  return (
    <Animated.View
      entering={FadeInDown.duration(200)}
      exiting={FadeOutDown.duration(150)}
      style={[styles.container, { paddingBottom: Math.max(insets.bottom, 16) }]}
    >
      {hasGlassSupport ? (
        <GlassView style={styles.glassContainer} glassEffectStyle="regular" tintColor="dark">
          {content}
        </GlassView>
      ) : (
        <BlurView intensity={80} tint="dark" style={styles.blurContainer}>
          {content}
        </BlurView>
      )}
    </Animated.View>
  );
}
