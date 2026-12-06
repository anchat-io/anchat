/**
 * ReceivedBubbleSurface — the SINGLE source of truth for the received message
 * surface (text, voice, captions, document, reaction pills).
 *
 * Deliberately simple: the original translucent-white fill, now applied
 * IDENTICALLY everywhere. That was the whole point of the refactor — before,
 * each surface hard-coded its own slightly-different value (0.1 / 0.08 / grey /
 * etc.). Now the look lives in ONE place, so changing the received-bubble colour
 * for the entire app (every surface, iOS + Android) is a one-line edit here.
 *
 * Pass the container style (borderRadius / padding / layout) via `style`; the
 * children render inside. `active` deepens the fill for the "your own reaction"
 * pill state.
 */

import type { ReactNode } from "react";
import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";

interface ReceivedBubbleSurfaceProps {
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
  active?: boolean;
}

export function ReceivedBubbleSurface({ style, children, active }: ReceivedBubbleSurfaceProps) {
  return <View style={[style, styles.surface, active && styles.surfaceActive]}>{children}</View>;
}

const styles = StyleSheet.create({
  // ── The received-bubble colour. Change these two values to restyle every
  //    received surface across the whole app. ────────────────────────────────
  surface: {
    backgroundColor: "rgba(255, 255, 255, 0.1)",
  },
  surfaceActive: {
    backgroundColor: "rgba(255, 255, 255, 0.18)",
  },
});
