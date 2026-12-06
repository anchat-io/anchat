/**
 * ChatScrollDownButton
 * Floating button to scroll to the newest message in chat
 */

import { IconSymbol } from "@/ui/IconSymbol";
import { useTheme } from "@/ui/theme";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import { BlurView } from "expo-blur";
import { TouchableOpacity, View, Text, StyleSheet, Platform } from "react-native";

interface ChatScrollDownButtonProps {
  onPress: () => void;
  newMessagesCount?: number;
}

export function ChatScrollDownButton({ onPress, newMessagesCount = 0 }: ChatScrollDownButtonProps) {
  const { theme } = useTheme();
  const hasGlassSupport = isLiquidGlassAvailable();

  return (
    <View style={styles.container}>
      <TouchableOpacity onPress={onPress} activeOpacity={0.7}>
        {hasGlassSupport ? (
          <GlassView style={styles.button} glassEffectStyle="regular" tintColor="dark">
            <View style={styles.buttonContent}>
              <IconSymbol name="chevron.down" size={20} color={theme.colors.textSecondary} />
            </View>
          </GlassView>
        ) : Platform.OS === "android" ? (
          <View style={[styles.blurWrapper, { backgroundColor: "rgba(40, 40, 40, 0.95)" }]}>
            <View style={styles.buttonContent}>
              <IconSymbol name="chevron.down" size={20} color={theme.colors.textSecondary} />
            </View>
          </View>
        ) : (
          <BlurView intensity={80} tint="dark" style={styles.blurWrapper}>
            <View style={styles.blurInner}>
              <IconSymbol name="chevron.down" size={20} color={theme.colors.textSecondary} />
            </View>
          </BlurView>
        )}
      </TouchableOpacity>

      {newMessagesCount > 0 && (
        <View style={[styles.badge, { borderColor: theme.colors.primary }]} pointerEvents="none">
          <Text style={[styles.badgeText, { color: theme.colors.primary }]}>
            {newMessagesCount > 99 ? "99+" : newMessagesCount}
          </Text>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    // Parent handles positioning
  },
  button: {
    width: 48,
    height: 48,
    borderRadius: 24,
    overflow: "hidden",
    justifyContent: "center",
    alignItems: "center",
  },
  buttonContent: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
  },
  blurWrapper: {
    width: 48,
    height: 48,
    borderRadius: 24,
    overflow: "hidden",
  },
  blurInner: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    // Matches ReactionNotification + ChatInput send/attachment buttons so
    // the three floating round controls share the same non-liquid-glass
    // appearance on iOS. Previously used rgba(0,0,0,0.3) which looked
    // noticeably darker next to the others.
    backgroundColor: "rgba(255, 255, 255, 0.08)",
  },
  badge: {
    position: "absolute",
    top: -6,
    right: -6,
    minWidth: 20,
    height: 20,
    borderRadius: 10,
    // Outlined cyan badge to MATCH the other floating badges (ReactionNotification):
    // dark bg + cyan border + cyan text (borderColor + text color set inline from
    // theme.colors.primary). NOT the old hardcoded iOS-red fill.
    backgroundColor: "rgba(0, 0, 0, 0.6)",
    borderWidth: 1.5,
    justifyContent: "center",
    alignItems: "center",
    paddingHorizontal: 5,
  },
  badgeText: {
    fontSize: 11,
    fontWeight: "bold",
  },
});
