/**
 * The bar a member sees in a read-only room, in the composer's slot: nothing to
 * type into, attach or send, and no Reply. Read by a screen reader as one
 * element.
 */
import React from "react";
import { Platform, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { IconSymbol } from "@/ui/IconSymbol";
import { useTheme } from "@/ui/theme";

export const READ_ONLY_ROOM_TITLE = "Read only";
export const READ_ONLY_ROOM_DETAIL = "Only the owner and admins can post.";

export function ReadOnlyRoomBar() {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  return (
    <View
      accessible
      accessibilityLabel={`${READ_ONLY_ROOM_TITLE}. ${READ_ONLY_ROOM_DETAIL}`}
      style={[
        styles.bar,
        {
          borderTopColor: theme.colors.border,
          backgroundColor: theme.colors.background,
          // The composer's own bottom padding (ChatInput), so the bar sits
          // where the composer sits.
          paddingBottom: insets.bottom + (Platform.OS === "android" ? 12 : 4),
        },
      ]}
    >
      <View style={styles.titleRow}>
        <IconSymbol name="megaphone.fill" size={16} color={theme.colors.primary} />
        <Text
          style={{
            color: theme.colors.text,
            fontSize: theme.typography.fontSize.md,
            fontWeight: theme.typography.fontWeight.medium,
          }}
        >
          {READ_ONLY_ROOM_TITLE}
        </Text>
      </View>
      <Text
        style={[
          styles.detail,
          { color: theme.colors.textSecondary, fontSize: theme.typography.fontSize.sm },
        ]}
      >
        {READ_ONLY_ROOM_DETAIL}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    borderTopWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    paddingTop: 12,
    paddingHorizontal: 16,
  },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  detail: {
    marginTop: 2,
    textAlign: "center",
  },
});
