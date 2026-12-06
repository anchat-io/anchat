import React from "react";
import { StyleSheet, Text, View } from "react-native";
import { useTheme } from "@/ui/theme";

/**
 * What the App Lock's gate draws while the device's keyguard is locked and no call surface covers
 * the app (gateSurfaces' `"keyguard"` reason; Android only, `keyguardLocked` is false on iOS).
 *
 * Nothing is loading here and nothing changes until the user unlocks the phone, so it says that
 * and nothing else: no spinner (that told the user to wait for something that never comes, Pixel), and no button. It is opaque and swallows every touch: nothing of the
 * app may be seen or reached over the keyguard.
 *
 * It is the fail-safe, not the way out. A call minimised on a locked phone sends the task to the
 * back natively (KeyguardCallGrant.kt), so the system's lock screen shows instead of this; the
 * way back is the system's unlock, then the app (the App Lock per its setting), then the mini
 * player. No unlock request and no "back to call" button are offered from here.
 */
export function KeyguardCover() {
  const { theme } = useTheme();
  return (
    <View style={[styles.cover, { backgroundColor: theme.colors.background }]} pointerEvents="auto">
      <Text style={[styles.text, { color: theme.colors.textSecondary }]}>Your phone is locked</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  cover: {
    ...StyleSheet.absoluteFill,
    alignItems: "center",
    justifyContent: "center",
    zIndex: 9998,
    elevation: 9998,
  },
  text: {
    fontSize: 15,
    textAlign: "center",
    paddingHorizontal: 32,
  },
});
