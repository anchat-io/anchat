/**
 * SuspensionBanner: on top of the Chats list while the
 * account's suspension holds. Not closable: it is the durable surface (the
 * notice from AnChat lives 90 days at most, the suspension may last longer).
 */

import React from "react";
import { StyleSheet, Text, View } from "react-native";
import { useTheme } from "@/ui/theme/ThemeProvider";
import { suspensionBannerDetail, suspensionBannerTitle } from "../suspensionText";

export function SuspensionBanner({ until }: { until: number | null }) {
  const colors = useTheme().theme.colors;
  const detail = suspensionBannerDetail(until);
  return (
    <View
      style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.error }]}
      accessibilityRole="alert"
      accessibilityLabel={`${suspensionBannerTitle()}. ${detail}`}
      testID="suspension-banner"
    >
      <Text style={[styles.title, { color: colors.error }]}>{suspensionBannerTitle()}</Text>
      <Text style={[styles.detail, { color: colors.text }]}>{detail}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { marginHorizontal: 16, marginVertical: 8, padding: 14, borderRadius: 12, borderWidth: 1 },
  title: { fontSize: 15, fontWeight: "600", marginBottom: 4 },
  detail: { fontSize: 14, lineHeight: 20 },
});
