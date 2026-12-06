/**
 * Redeem a gift code: its own screen, reached from the
 * last rows of Settings beside About. The entry itself is
 * `RedeemGiftCode`; the server decides the tier and the period.
 */
import React from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { Stack } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { useTheme } from "@/ui/theme";
import { InnerGlassHeader } from "@/ui";
import { RedeemGiftCode } from "../components/PremiumSection/RedeemGiftCode";

const HEADER_CLEARANCE = 72;

export default function RedeemGiftCodeScreen() {
  const router = useGuardedRouter();
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <Stack.Screen options={{ headerShown: false }} />
      <InnerGlassHeader title="Gift code" onBackPress={() => router.back()} />
      <ScrollView
        contentContainerStyle={[styles.content, { paddingTop: insets.top + HEADER_CLEARANCE }]}
        keyboardShouldPersistTaps="handled"
      >
        <RedeemGiftCode />
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  content: { paddingHorizontal: 16, paddingBottom: 32 },
});
