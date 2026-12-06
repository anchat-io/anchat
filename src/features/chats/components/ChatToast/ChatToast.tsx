/**
 * ChatToast
 * Animated toast notification for chat actions (copied, saved, etc.)
 */

import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import { Text, StyleSheet } from "react-native";

interface ChatToastProps {
  message: string;
  visible: boolean;
}

export function ChatToast({ message, visible }: ChatToastProps) {
  if (!visible) return null;

  return (
    <Animated.View
      entering={FadeIn.duration(200)}
      exiting={FadeOut.duration(200)}
      style={styles.overlay}
    >
      <Text style={styles.text}>{message}</Text>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  overlay: {
    position: "absolute",
    top: "45%",
    left: "50%",
    transform: [{ translateX: -50 }, { translateY: -20 }],
    backgroundColor: "rgba(0, 0, 0, 0.7)",
    paddingHorizontal: 24,
    paddingVertical: 12,
    borderRadius: 8,
    zIndex: 9999,
  },
  text: {
    color: "#fff",
    fontSize: 14,
    fontWeight: "500",
  },
});
