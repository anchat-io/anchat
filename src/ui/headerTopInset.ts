/**
 * Where a screen's floating header starts, below the status bar and any display cutout, the
 * same on every screen and every phone (the back button must sit right on every
 * device). The chat header's rule, now shared: on Android the larger of the safe-area inset and
 * the status bar's height (some phones put the punch-hole camera inside the status-bar band and
 * report a smaller inset); on iOS the inset plus 4. Never less than the inset.
 */
import { Platform, StatusBar } from "react-native";

export function headerTopInset(insetTop: number): number {
  return Platform.OS === "android"
    ? Math.max(insetTop, StatusBar.currentHeight ?? 0)
    : insetTop + 4;
}
