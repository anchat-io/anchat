/**
 * One line under the recovery words on iPhone: "Type the words:
 * don't dictate them."
 *
 * An `alwaysPrivate` field never offers dictation, because a dictated recovery
 * word would leave the phone for the keyboard maker's servers. Android hides the
 * keyboard's microphone for that field (PrivateEditText). iOS has no public
 * UIKit API that hides dictation for one field, so nothing can be set there and
 * the screen tells the owner instead. Every screen that renders an
 * `alwaysPrivate` field renders this; a spec holds it.
 */

import React from "react";
import { Platform, StyleSheet, Text } from "react-native";
import { useTheme } from "@/ui/theme";
import { NO_DICTATION_HINT } from "./privateInputTraits";

export function NoDictationHint() {
  const { theme } = useTheme();
  // Android hides the microphone itself: the note would describe nothing there.
  if (Platform.OS !== "ios") return null;
  return (
    <Text style={[styles.hint, { color: theme.colors.textSecondary }]}>{NO_DICTATION_HINT}</Text>
  );
}

const styles = StyleSheet.create({
  hint: { fontSize: 13, marginTop: 4, marginLeft: 4 },
});
