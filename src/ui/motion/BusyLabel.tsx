/**
 * A button's label that turns into the spinner while the button works, without
 * the button changing size (`busyLabelLayout.ts`).
 *
 * The spinner shows only once `busy` has held 300 ms (`useDelayedFlag`): a fast
 * answer never blanks the label. The swap is a cross-fade of `fast`, or the
 * 100 ms fade under reduced motion.
 *
 *   <Pressable busy={saving} onPress={save} style={styles.button}>
 *     <BusyLabel busy={saving} tone="onPrimary">
 *       <Text style={styles.buttonText}>Save</Text>
 *     </BusyLabel>
 *   </Pressable>
 */
import React, { useEffect, useState, type ReactNode } from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";
import Animated, {
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { motion } from "@/ui/theme/motion";
import { BUSY_LABEL_LAYOUT, busyLabelOpacity } from "./busyLabelLayout";
import { timingFor, useReducedMotion } from "./reducedMotion";
import { Spinner, type SpinnerTone } from "./Spinner";
import { useDelayedFlag } from "./useDelayedFlag";

export interface BusyLabelProps {
  busy: boolean;
  /** The label, always laid out: its size is the box's size. */
  children: ReactNode;
  tone?: SpinnerTone;
  /** The spinner's size; 18 suits a button's label line. */
  spinnerSize?: number;
  style?: StyleProp<ViewStyle>;
}

export function BusyLabel({
  busy,
  children,
  tone = "onPrimary",
  spinnerSize = 18,
  style,
}: BusyLabelProps) {
  const reduced = useReducedMotion();
  const spinnerShown = useDelayedFlag(busy);
  const shown = useSharedValue(spinnerShown ? 1 : 0);
  // The spinner stays mounted through its fade-out, and leaves once it is done.
  const [spinnerMounted, setSpinnerMounted] = useState(spinnerShown);

  useEffect(() => {
    const swap = timingFor(reduced, motion.duration.fast);
    if (spinnerShown) {
      setSpinnerMounted(true);
      shown.value = withTiming(1, swap);
      return;
    }
    shown.value = withTiming(0, swap, finished => {
      if (finished) runOnJS(setSpinnerMounted)(false);
    });
  }, [spinnerShown, reduced, shown]);

  const labelStyle = useAnimatedStyle(() => ({ opacity: busyLabelOpacity(shown.value).label }));
  const spinnerStyle = useAnimatedStyle(() => ({
    opacity: busyLabelOpacity(shown.value).spinner,
  }));

  return (
    <View style={[BUSY_LABEL_LAYOUT.box, style]}>
      <Animated.View style={[BUSY_LABEL_LAYOUT.label, labelStyle]}>{children}</Animated.View>
      <Animated.View pointerEvents="none" style={[BUSY_LABEL_LAYOUT.spinnerSlot, spinnerStyle]}>
        {spinnerMounted && <Spinner size={spinnerSize} tone={tone} />}
      </Animated.View>
    </View>
  );
}
