import React, { useMemo } from "react";
import { TouchableOpacity, View, Text, Platform } from "react-native";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import { BlurView } from "expo-blur";
import { useTheme } from "@/ui/theme";
import { IconSymbol } from "@/ui/IconSymbol";
import { createStyles } from "./ReactionNotification.styles";

interface ReactionNotificationProps {
  emoji: string;
  count: number;
  onPress: () => void;
  /** #263: long-press = "mark all reactions read" (clears without jumping). */
  onLongPress?: () => void;
  visible: boolean;
  style?: any;
}

export function ReactionNotification({
  emoji,
  count,
  onPress,
  onLongPress,
  visible,
  style,
}: ReactionNotificationProps) {
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const hasGlassSupport = isLiquidGlassAvailable();

  if (!visible) return null;

  // Dynamic bottom: same formula as MentionNotification. ChatScreen passes
  // `style.bottom` when this is stacked above the mention button.

  return (
    <View style={[styles.container, style]}>
      {hasGlassSupport ? (
        <TouchableOpacity
          onPress={onPress}
          onLongPress={onLongPress}
          activeOpacity={0.7}
          style={styles.buttonContainer}
        >
          <GlassView
            style={styles.glassButton}
            glassEffectStyle="regular"
            tintColor="dark"
            isInteractive={true}
          >
            <View style={styles.buttonContent} pointerEvents="none">
              <IconSymbol name="heart.fill" size={20} color={theme.colors.text} />
            </View>
          </GlassView>
        </TouchableOpacity>
      ) : Platform.OS === "android" ? (
        <TouchableOpacity
          onPress={onPress}
          onLongPress={onLongPress}
          activeOpacity={0.8}
          style={styles.buttonContainer}
        >
          <View
            style={[
              styles.glassButton,
              { borderRadius: 24, overflow: "hidden", backgroundColor: "rgba(40, 40, 40, 0.95)" },
            ]}
          >
            <View style={styles.buttonContent} pointerEvents="none">
              <IconSymbol name="heart.fill" size={20} color={theme.colors.text} />
            </View>
          </View>
        </TouchableOpacity>
      ) : (
        <TouchableOpacity
          onPress={onPress}
          onLongPress={onLongPress}
          activeOpacity={0.8}
          style={styles.buttonContainer}
        >
          <BlurView
            intensity={80}
            tint="dark"
            style={[styles.glassButton, { borderRadius: 24, overflow: "hidden" }]}
          >
            <View style={styles.blurInner} pointerEvents="none">
              <IconSymbol name="heart.fill" size={20} color={theme.colors.text} />
            </View>
          </BlurView>
        </TouchableOpacity>
      )}

      <View style={styles.badge} pointerEvents="none">
        <Text style={styles.badgeText}>{count}</Text>
      </View>
    </View>
  );
}
