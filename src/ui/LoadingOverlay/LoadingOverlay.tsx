import React from "react";
import { View, Text } from "react-native";
import { Spinner } from "@/ui/motion";
import { useTheme } from "@/ui/theme";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { createStyles } from "./LoadingOverlay.styles";
import { LoadingOverlayProps, LOADING_MESSAGES } from "./LoadingOverlay.types";

/**
 * Centralized loading overlay component.
 * Replaces duplicate loading overlays across the app.
 *
 * Usage:
 * - type="encryption" - spinner only (no message)
 * - type="connection" - "Reconnecting..."
 * - type="no_internet" - Full "Connection Unavailable" screen with wifi icon
 * - type="loading" - Generic "Loading..."
 */
export function LoadingOverlay({
  visible,
  type,
  message,
  subtitle,
  useThemeColors = false,
}: LoadingOverlayProps) {
  const { theme } = useTheme();
  const styles = createStyles(theme, useThemeColors);

  if (!visible) return null;

  const displayMessage = message ?? LOADING_MESSAGES[type];

  // Special rendering for "no_internet" type
  if (type === "no_internet") {
    return (
      <View style={styles.container}>
        <View style={styles.content}>
          {/* WiFi off icon */}
          <IconSymbol name="wifi.slash" size={64} color="#667667" style={styles.wifiIcon} />

          <Text style={styles.title}>{displayMessage}</Text>

          <Text style={styles.subtitle}>
            {subtitle ?? "Please check your internet connection and try again."}
          </Text>

          <View style={styles.reconnectingRow}>
            <Spinner size={20} tone="brand" />
            <Text style={styles.reconnectingText}>Waiting for connection...</Text>
          </View>
        </View>
      </View>
    );
  }

  // Standard loading overlay (encryption, connection, loading)
  return (
    <View style={styles.container}>
      <View style={styles.content}>
        <Spinner size={36} tone="brand" />
        {displayMessage ? <Text style={styles.text}>{displayMessage}</Text> : null}
      </View>
    </View>
  );
}
