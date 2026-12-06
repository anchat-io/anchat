import React, { useMemo } from "react";
import { TouchableOpacity, View, Text, Platform } from "react-native";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import { BlurView } from "expo-blur";
import { useTheme } from "@/ui/theme";
import { IconSymbol } from "@/ui/IconSymbol";
import { createStyles } from "./MentionNotification.styles";

interface MentionNotificationProps {
  count: number;
  onPress: () => void;
  /** #263: long-press = "mark all mentions read" (clears without jumping). */
  onLongPress?: () => void;
  visible: boolean;
  style?: any;
}

export function MentionNotification({
  count,
  onPress,
  onLongPress,
  visible,
  style,
}: MentionNotificationProps) {
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const hasGlassSupport = isLiquidGlassAvailable();

  if (!visible) return null;

  // Dynamic bottom: matches ChatInput's own safe-area-aware bottom padding
  // so the gap above the send button stays constant across devices.
  // Override is the BASE position; ChatScreen may pass `style.bottom` to
  // shift this button higher when it's stacked above other floating buttons.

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
              <IconSymbol name="at" size={22} color={theme.colors.text} />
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
              <IconSymbol name="at" size={22} color={theme.colors.text} />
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
              <IconSymbol name="at" size={22} color={theme.colors.text} />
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
