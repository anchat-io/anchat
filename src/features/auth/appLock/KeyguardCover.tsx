import React from "react";
import { StyleSheet, View } from "react-native";
import { useTheme } from "@/ui/theme";

/**
 * What the App Lock's gate draws while the device's keyguard is locked, no call surface covers
 * the app and the lock is not what is drawn (gateSurfaces' `"keyguard"` reason; Android only,
 * `keyguardLocked` is false on iOS). An engaged lock is drawn there itself, held at rest.
 *
 * Nothing is loading here and nothing changes until the user unlocks the phone, so it shows
 * nothing at all: no spinner (that told the user to wait for something that never comes, Pixel),
 * no button and no sentence. A sentence about the lock could only be read after the phone was
 * already unlocked, in the turn before JS learns of the unlock, so all it ever said was stale.
 * It is opaque and swallows every touch: nothing of the app may be seen or reached over the
 * keyguard.
 *
 * It is the fail-safe, not the way out. A call minimised on a locked phone sends the task to the
 * back natively (KeyguardCallGrant.kt), so the system's lock screen shows instead of this; the
 * way back is the system's unlock, then the app (the App Lock per its setting), then the mini
 * player. No unlock request and no "back to call" button are offered from here.
 */
export function KeyguardCover() {
  const { theme } = useTheme();
  return (
    <View
      style={[styles.cover, { backgroundColor: theme.colors.background }]}
      pointerEvents="auto"
    />
  );
}

const styles = StyleSheet.create({
  cover: {
    ...StyleSheet.absoluteFill,
    zIndex: 9998,
    elevation: 9998,
  },
});
