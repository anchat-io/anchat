/**
 * Not-found screen — the expo-router catch-all for unmatched routes.
 *
 * Branded to match the app's in-screen error states (e.g. GroupProfileScreen's
 * "Group not found"): icon + title + subtitle + a single primary action.
 *
 * Only an in-app route that does not exist lands here: no address the system
 * opens the app with is routed (`+native-intent`). A spinner first, the
 * not-found UI after a short window, so a route that is being replaced never
 * flashes "page not found".
 */

import React, { useEffect, useState } from "react";
import { StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { Spinner } from "@/ui/motion";
import { Stack, usePathname } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { useTheme } from "@/ui/theme";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { logger } from "@/infrastructure/logger";

export default function NotFoundScreen() {
  const router = useGuardedRouter();
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const [showNotFound, setShowNotFound] = useState(false);

  // Which in-app route landed here, said when the screen is shown.
  const pathname = usePathname();
  useEffect(() => {
    const t = setTimeout(() => {
      setShowNotFound(true);
      logger.warn("route.not_found", { pathname });
    }, 2500);
    return () => clearTimeout(t);
  }, [pathname]);

  const goHome = () => {
    if (router.canGoBack()) router.back();
    else router.replace("/(tabs)" as any);
  };

  if (!showNotFound) {
    return (
      <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
        <Stack.Screen options={{ headerShown: false }} />
        <Spinner size={36} tone="brand" />
      </View>
    );
  }

  return (
    <View
      style={[
        styles.container,
        {
          backgroundColor: theme.colors.background,
          paddingTop: insets.top,
          paddingBottom: insets.bottom,
        },
      ]}
    >
      <Stack.Screen options={{ headerShown: false }} />
      <View style={styles.content}>
        <IconSymbol name="magnifyingglass" size={60} color={theme.colors.textSecondary} />
        <Text style={[styles.title, { color: theme.colors.text }]}>Page not found</Text>
        <Text style={[styles.subtitle, { color: theme.colors.textSecondary }]}>
          This page doesn&apos;t exist or the link couldn&apos;t be opened.
        </Text>
        <TouchableOpacity
          style={[styles.button, { backgroundColor: theme.colors.primary }]}
          onPress={goHome}
          activeOpacity={0.8}
        >
          <Text style={[styles.buttonText, { color: theme.colors.background }]}>Go home</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24 },
  content: { width: "100%", maxWidth: 360, alignItems: "center" },
  title: { fontSize: 22, fontWeight: "700", marginTop: 16, marginBottom: 8, textAlign: "center" },
  subtitle: { fontSize: 15, lineHeight: 22, textAlign: "center", marginBottom: 28 },
  button: {
    paddingHorizontal: 36,
    paddingVertical: 14,
    borderRadius: 14,
    minWidth: 200,
    alignItems: "center",
  },
  buttonText: { fontSize: 16, fontWeight: "600" },
});
