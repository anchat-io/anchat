/**
 * The Settings overlay's face when a vanish did not finish: the named failure,
 * "Try again" (when a new try can succeed) and "Close". It replaces the
 * "Vanishing your account…" progress inside the SAME modal, so the overlay
 * never closes while another native modal opens.
 */
import React from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useTheme } from "@/ui/theme";
import type { VanishFailure } from "../services/vanishFailure";

interface Props {
  failure: VanishFailure;
  onRetry: () => void;
  onClose: () => void;
}

export function VanishFailurePanel({ failure, onRetry, onClose }: Props) {
  const { theme } = useTheme();
  return (
    <View
      style={[styles.container, { backgroundColor: theme.colors.background }]}
      accessibilityRole="alert"
      testID="vanish-failure"
    >
      <Text style={[styles.title, { color: theme.colors.text }]}>{failure.title}</Text>
      <Text style={[styles.message, { color: theme.colors.textSecondary }]}>{failure.message}</Text>
      {failure.retryable && (
        <Pressable
          onPress={onRetry}
          style={[styles.button, { backgroundColor: theme.colors.error }]}
          accessibilityRole="button"
          testID="vanish-failure-retry"
        >
          <Text style={[styles.buttonText, { color: theme.colors.text }]}>Try again</Text>
        </Pressable>
      )}
      <Pressable
        onPress={onClose}
        style={styles.button}
        accessibilityRole="button"
        testID="vanish-failure-close"
      >
        <Text style={[styles.buttonText, { color: theme.colors.textSecondary }]}>Close</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, justifyContent: "center", alignItems: "center", padding: 32 },
  title: { fontSize: 18, fontWeight: "600", marginBottom: 12, textAlign: "center" },
  message: { fontSize: 14, textAlign: "center", marginBottom: 24 },
  button: {
    minWidth: 200,
    paddingVertical: 14,
    paddingHorizontal: 24,
    borderRadius: 12,
    alignItems: "center",
    marginTop: 8,
  },
  buttonText: { fontSize: 16, fontWeight: "600" },
});
