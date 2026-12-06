/**
 * The blank that stays.
 *
 * A duress or failed-attempts destruct raised its blank cover and could not
 * finish — the connection "up" but useless, a server slow to confirm. Lowering
 * it onto the PIN pad with "Wrong PIN" told a coercer the PIN was a special
 * one: a wrong PIN never blanks the screen. So it stays, exactly as blank as
 * the teardown cover, over everything including the lock, until the erase
 * (which ends the session and this cover with it) or the app is closed. The
 * vanish is not lost meanwhile: it is queued, or kept for the next connection.
 *
 * Mounted at the root, above the app lock.
 */
import React, { useSyncExternalStore } from "react";
import { StyleSheet, View } from "react-native";

import { useTheme } from "@/ui/theme";
import { authStore } from "@/state/stores/authStore";
import { useDuressHold } from "./appLockVisibility";

function readSignedIn(): boolean {
  return !!authStore.getState().userId;
}

export function DuressHoldCover(): React.ReactElement | null {
  const held = useDuressHold();
  // The erase ends the session; the cover ends with it, and login shows.
  const signedIn = useSyncExternalStore(authStore.subscribe, readSignedIn, readSignedIn);
  const { theme } = useTheme();
  // The hold itself ends with the session (`holdDuressCover`); this only
  // keeps a blank off the frame in which the session has already gone.
  if (!held || !signedIn) return null;
  return (
    <View
      style={[StyleSheet.absoluteFill, styles.cover, { backgroundColor: theme.colors.background }]}
      accessibilityViewIsModal
    />
  );
}

const styles = StyleSheet.create({ cover: { zIndex: 10000, elevation: 10000 } });
