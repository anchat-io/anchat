/**
 * The one small button of a profile's lists: Add member, Add room, and every
 * "See all" / "See more" under a list. A tinted pill of the primary colour with a hairline of
 * it, its label and an optional trailing icon; `wide` stretches it to the list's width for the
 * buttons under a list, so they read as the list's own action, not as a stray link.
 */
import React from "react";
import { StyleSheet, Text } from "react-native";
import { IconSymbol, type IconSymbolName } from "@/ui/IconSymbol";
import { Pressable } from "@/ui/motion";
import { useTheme } from "@/ui/theme";

export interface ListActionButtonProps {
  label: string;
  onPress: () => void;
  icon?: IconSymbolName;
  /** Under a list: the list's full width. In a header: its own width. */
  wide?: boolean;
  accessibilityHint?: string;
}

const HEIGHT = 34;

export function ListActionButton({
  label,
  onPress,
  icon,
  wide = false,
  accessibilityHint,
}: ListActionButtonProps) {
  const { theme } = useTheme();
  const tint = theme.colors.primary;
  return (
    <Pressable
      feedback="opacity"
      onPress={onPress}
      accessibilityRole="button"
      accessibilityHint={accessibilityHint}
      style={[
        styles.button,
        wide && styles.wide,
        { backgroundColor: `${tint}1A`, borderColor: `${tint}59` },
      ]}
    >
      <Text style={[styles.label, { color: tint }]}>{label}</Text>
      {icon ? <IconSymbol name={icon} size={14} color={tint} /> : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    height: HEIGHT,
    borderRadius: HEIGHT / 2,
    borderWidth: StyleSheet.hairlineWidth * 2,
    paddingHorizontal: 14,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  wide: {
    alignSelf: "stretch",
    marginTop: 10,
  },
  label: {
    fontSize: 13,
    fontWeight: "600",
  },
});
