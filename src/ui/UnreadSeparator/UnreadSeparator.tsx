/**
 * Unread Separator Component
 * Divider rendered directly above the first unread message ("New messages").
 * The chat screen pins the boundary to a message id (derived from the read
 * cursor captured on open), so it stays put as new messages arrive.
 */

import { useTheme } from "@/ui/theme";
import React from "react";
import { Text, View } from "react-native";
import { styles } from "./UnreadSeparator.styles";

interface UnreadSeparatorProps {
  label?: string;
}

export function UnreadSeparator({ label = "New messages" }: UnreadSeparatorProps) {
  const { theme } = useTheme();

  return (
    <View style={styles.container}>
      <View style={[styles.line, { backgroundColor: theme.colors.primary }]} />
      <Text style={[styles.label, { color: theme.colors.primary }]}>{label}</Text>
      <View style={[styles.line, { backgroundColor: theme.colors.primary }]} />
    </View>
  );
}
