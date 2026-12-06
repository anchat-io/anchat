/**
 * SilentTeardownScreen — an opaque, themed, contentless full-screen cover.
 *
 * Rendered by AuthProvider's teardown gate when `authStore.getIsLoggingOutSilent()`
 * is true (the App-Lock duress wipe). Unlike LoadingOverlay it shows
 * NO spinner and NO text: after the duress PIN the screen simply goes to the app
 * background and then lands on /login, so a coercer sees an ordinary transition,
 * never a "Signing you out…" / "Deleting your account…" message that would reveal
 * the wipe. Opaque so no render-path content leaks through during the teardown.
 */

import { View, StyleSheet } from "react-native";
import { useTheme } from "@/ui/theme";

const styles = StyleSheet.create({
  fill: { flex: 1 },
});

export function SilentTeardownScreen() {
  const { theme } = useTheme();
  return <View style={[styles.fill, { backgroundColor: theme.colors.background }]} />;
}
