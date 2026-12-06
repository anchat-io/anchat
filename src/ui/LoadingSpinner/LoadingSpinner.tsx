// Loading spinner component - uses theme tokens (dark theme only)
import React from "react";
import { StyleSheet, Text, View } from "react-native";
import { Spinner } from "@/ui/motion/Spinner";
import { useTheme } from "../theme/ThemeProvider";

interface LoadingSpinnerProps {
  message?: string;
  size?: "small" | "large";
}

/** The sizes `ActivityIndicator` drew, kept so every caller looks the same size. */
const SPINNER_SIZE: Record<NonNullable<LoadingSpinnerProps["size"]>, number> = {
  small: 20,
  large: 36,
};

export function LoadingSpinner({ message, size = "large" }: LoadingSpinnerProps) {
  const { theme } = useTheme();

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <Spinner size={SPINNER_SIZE[size]} />
      {message && (
        <Text style={[styles.message, { color: theme.colors.textSecondary }]}>{message}</Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
  },
  message: {
    marginTop: 16,
    fontSize: 14,
  },
});
