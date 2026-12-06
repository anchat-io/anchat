/**
 * The fixed-height slots of the PIN screens (the lock screen, the App Lock
 * settings gate and prompt, the step-up).
 *
 * Every PIN screen centres its column (`justifyContent: "center"`), so a row
 * that appears, disappears or grows moves EVERYTHING in the column, the pad
 * included: the owner saw the pad drop a few points on every entry (the
 * spinner row taller than the dots), and by a whole button's height on the last
 * digit of a settings prompt (Cancel removed while the PIN was checked). So a
 * row whose content comes and goes (the wrong-PIN line, the lockout countdown,
 * a Try Again, the busy spinner) is ALWAYS rendered, in a slot of a fixed
 * height; only what is inside the slot changes. `tests/specs/pin-screen-layout.test.ts`
 * holds every PIN screen to it.
 */

import React from "react";
import { Text, View, type StyleProp, type ViewStyle } from "react-native";
import { pinSlotStyles, pinStatusHeight } from "./pinSlotLayout";

/** A box of a fixed height: what is inside changes, the column around it does not move. */
export function PinSlot({
  height,
  style,
  children,
}: {
  height: number;
  /** Margins only: the height is the slot's own. */
  style?: StyleProp<ViewStyle>;
  children?: React.ReactNode;
}) {
  return <View style={[pinSlotStyles.slot, style, { height }]}>{children}</View>;
}

/** A line of status text in a slot of `lines` lines; empty when there is nothing to say. */
export function PinStatusLine({
  text,
  lines,
  color,
  style,
}: {
  text: string | null;
  lines: 1 | 2;
  color: string;
  style?: StyleProp<ViewStyle>;
}) {
  return (
    <PinSlot height={pinStatusHeight(lines)} style={style}>
      <Text style={[pinSlotStyles.status, { color }]} numberOfLines={lines}>
        {text ?? ""}
      </Text>
    </PinSlot>
  );
}
