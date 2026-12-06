/**
 * Not-found screen — the expo-router catch-all for unmatched routes.
 *
 * Branded to match the app's in-screen error states (e.g. GroupProfileScreen's
 * "Group not found"): icon + title + subtitle + a single primary action.
 *
 * Manually-handled deep links (anchat://g/<slug> → DeepLinkService →
 * /group-preview) transiently land here for a moment before the listener
 * redirects, because expo-router can't map those URL shapes to a file route.
 * So we show a spinner first and only reveal the real not-found UI if no
 * redirect happens within a short window — no "page not found" flash.
 */

import React, { useEffect, useRef, useState } from "react";
import { StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { Spinner } from "@/ui/motion";
import { Stack, usePathname } from "expo-router";
import * as Linking from "expo-linking";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { extractGroupSlugFromUrl } from "@/services/DeepLinkService";
import { useTheme } from "@/ui/theme";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { logger } from "@/infrastructure/logger";

export default function NotFoundScreen() {
  const router = useGuardedRouter();
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const [showNotFound, setShowNotFound] = useState(false);

  // A group link (https://<link host>/<slug> or anchat://g/<slug>) can't be
  // mapped to a file route by expo-router, so it transiently lands here. Resolve
  // it OURSELVES — the single recovery point:
  //   - REPLACE (not push) so this not-found screen leaves the stack — otherwise
  //     "back" from the group returns here (the reported bug).
  //   - Driven off Linking.useURL() so it fires the instant the URL is known,
  //     NOT after the bootstrap-gated useDeepLinks handler (which is why the
  //     "page not found" text used to show for a few seconds before the group).
  // extractGroupSlugFromUrl returns null for any non-group URL, so a genuine
  // 404 still falls through to the real not-found UI below.
  const url = Linking.useURL();
  const redirectedRef = useRef(false);
  useEffect(() => {
    if (redirectedRef.current || !url) return;
    const slug = extractGroupSlugFromUrl(url);
    if (slug) {
      redirectedRef.current = true;
      router.replace(`/g/${encodeURIComponent(slug)}` as any);
    }
  }, [url, router]);

  // Which address landed here, said when the screen is shown (it showed
  // after a call, and nothing said what the app had been opened with).
  const pathname = usePathname();
  useEffect(() => {
    const t = setTimeout(() => {
      setShowNotFound(true);
      logger.warn("route.not_found", { pathname, url: url ?? null });
    }, 2500);
    return () => clearTimeout(t);
  }, [pathname, url]);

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
