/**
 * EmptyState Component
 * Theme-aware empty state display
 */

import React, { ReactNode } from "react";
import { View, Text } from "react-native";
import { useTheme } from "@/ui/theme";
import { createStyles } from "./EmptyState.styles";

interface EmptyStateProps {
  message: string;
  icon?: string | ReactNode;
}

export default function EmptyState({ message, icon }: EmptyStateProps) {
  const { theme } = useTheme();
  const styles = createStyles(theme);

  return (
    <View style={styles.container}>
      {icon && typeof icon === "string" ? (
        <Text style={styles.icon}>{icon}</Text>
      ) : (
        icon && <View style={styles.icon}>{icon}</View>
      )}
      <Text style={styles.message}>{message}</Text>
    </View>
  );
}
