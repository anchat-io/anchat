/**
 * The buttons under a cover profile: a large filled pill (the friend's
 * Message), round icon buttons beside it (Call, Video, Search, each in its colour),
 * and plain pills (the own profile's Edit photo / Edit bio). Each is a `Pressable`
 * (`@/ui/motion`); a busy one shows the spinner, a disabled one is dimmed. No shadow.
 */

import React from "react";
import { StyleSheet, Text, View } from "react-native";
import { IconSymbol, type IconSymbolName } from "@/ui/IconSymbol";
import { Pressable, Spinner } from "@/ui/motion";
import { useTheme } from "@/ui/theme";

export interface ProfileCoverButton {
  key: string;
  /** `primary`: the filled pill that takes the room; `icon`: a round button; `pill`: a plain pill. */
  kind: "primary" | "icon" | "pill";
  icon: IconSymbolName;
  /** The words (drawn on a pill, read aloud on an icon button). */
  label: string;
  /** The fill of a primary pill, the icon's colour otherwise. */
  color: string;
  onPress: () => void;
  disabled?: boolean;
  busy?: boolean;
}

const HEIGHT = 42;

export function ProfileCoverActions({
  buttons,
  testID,
}: {
  buttons: readonly ProfileCoverButton[];
  testID?: string;
}) {
  const { theme } = useTheme();
  const allIcons = buttons.length > 0 && buttons.every(b => b.kind === "icon");
  return (
    <View style={styles.row} testID={testID}>
      {buttons.map(button => {
        // Round icons alone in the row read as a stray glyph: with no pill beside them they become
        // labelled pills that share the row (a member's lone Mute, an admin's Mute
        // and Settings in a group with no Space).
        const b = allIcons ? { ...button, kind: "pill" as const } : button;
        const primary = b.kind === "primary";
        const tint = primary ? "#FFFFFF" : b.color;
        return (
          <Pressable
            key={b.key}
            onPress={b.onPress}
            disabled={b.disabled || b.busy}
            accessibilityRole="button"
            accessibilityLabel={b.label}
            accessibilityState={{ disabled: !!b.disabled, busy: !!b.busy }}
            style={[
              styles.button,
              b.kind === "icon" ? styles.icon : styles.grow,
              primary
                ? { backgroundColor: b.color }
                : { backgroundColor: "rgba(255,255,255,0.06)", borderColor: theme.colors.border },
              !primary && styles.outlined,
              b.disabled && styles.disabled,
            ]}
          >
            {b.busy ? (
              <Spinner size={18} tone={primary ? "onPrimary" : "muted"} />
            ) : (
              <IconSymbol name={b.icon} size={20} color={tint} />
            )}
            {b.kind !== "icon" ? (
              <Text style={[styles.label, { color: primary ? "#FFFFFF" : theme.colors.text }]}>
                {b.label}
              </Text>
            ) : null}
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: "row",
    // Round buttons alone (a private group has no Space pill) sit in the middle, not at one
    // edge with an empty stretch beside them; a pill that grows fills the row anyway.
    justifyContent: "center",
    gap: 8,
    marginTop: 14,
  },
  button: {
    height: HEIGHT,
    borderRadius: HEIGHT / 2,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  grow: {
    flex: 1,
    paddingHorizontal: 14,
  },
  icon: {
    width: HEIGHT,
  },
  outlined: {
    borderWidth: StyleSheet.hairlineWidth,
  },
  disabled: {
    opacity: 0.4,
  },
  label: {
    fontSize: 14,
    fontWeight: "700",
  },
});
