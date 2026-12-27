/**
 * BreakPhoneStoreKeyScreen — the DEVELOPMENT BUILD's break of the phone store's key, so the
 * screen a store that cannot be opened draws can be brought up on a phone. Delete the key item,
 * replace it with other bytes, or shorten it (`breakPhoneStoreKeyForTesting`); the next launch
 * meets the break. The route (`dev-tools/break-phone-store-key`) and the Settings row exist in the
 * development app's bundle alone (`scripts/metro-variants.cjs`).
 */

import React, { useCallback, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { Stack } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { useTheme } from "@/ui/theme";
import { CardWrapper, InnerGlassHeader } from "@/ui";
import { logger } from "@/infrastructure/logger";
import { breakPhoneStoreKeyForTesting, type KeyBreak } from "./breakKeyForTesting";

const HEADER_CLEARANCE = 72;

const BREAKS: { how: KeyBreak; label: string; then: string }[] = [
  { how: "delete", label: "Delete the key", then: "key lost" },
  { how: "replace", label: "Replace the key", then: "key wrong" },
  { how: "shorten", label: "Shorten the key", then: "key malformed" },
];

export default function BreakPhoneStoreKeyScreen() {
  const router = useGuardedRouter();
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const [status, setStatus] = useState<string | null>(null);
  const [running, setRunning] = useState(false);

  const run = useCallback(async (how: KeyBreak, then: string) => {
    setRunning(true);
    try {
      await breakPhoneStoreKeyForTesting(how);
      setStatus(`Done. Close the app and open it again: ${then}.`);
    } catch (err) {
      logger.error("phone_store.key_break_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      setStatus(`Failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setRunning(false);
    }
  }, []);

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.background }}>
      <Stack.Screen options={{ headerShown: false }} />
      <InnerGlassHeader
        title="Break the phone store key (testing)"
        onBackPress={() => router.back()}
      />
      <ScrollView
        contentContainerStyle={{
          paddingTop: insets.top + HEADER_CLEARANCE,
          paddingHorizontal: 16,
          paddingBottom: insets.bottom + 24,
        }}
      >
        <CardWrapper style={styles.card}>
          {BREAKS.map(b => (
            <Pressable
              key={b.how}
              disabled={running}
              onPress={() => void run(b.how, b.then)}
              style={[
                styles.button,
                { backgroundColor: theme.colors.primary },
                running && { opacity: 0.4 },
              ]}
            >
              <Text style={[styles.buttonText, { color: theme.colors.background }]}>{b.label}</Text>
            </Pressable>
          ))}
          {status && <Text style={{ color: theme.colors.text }}>{status}</Text>}
        </CardWrapper>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { padding: 16, gap: 8 },
  button: { paddingVertical: 12, borderRadius: 10, alignItems: "center", marginTop: 8 },
  buttonText: { fontSize: 15, fontWeight: "700" },
});
