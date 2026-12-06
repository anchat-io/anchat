// Reusable card wrapper with glass styling
import { useTheme } from "@/ui/theme";
import React, { ReactNode } from "react";
import { StyleProp, View, ViewStyle } from "react-native";

interface CardWrapperProps {
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
  variant?: "light" | "strong";
  withShadow?: boolean;
  withGlow?: boolean;
}

export function CardWrapper({
  children,
  style,
  withShadow = true,
  withGlow = false,
}: CardWrapperProps) {
  const { theme } = useTheme();

  const shadowStyle = withGlow ? theme.effects.shadow.glow : theme.effects.shadow.medium;

  return (
    <View
      style={[
        {
          borderRadius: theme.borderRadius.lg,
          overflow: "hidden",
          backgroundColor: theme.colors.surface,
          borderWidth: 1,
          borderTopWidth: 1.5,
          borderColor: theme.colors.border,
          borderTopColor: theme.colors.borderLight,
        },
        withShadow && shadowStyle,
        style,
      ]}
    >
      {children}
    </View>
  );
}
