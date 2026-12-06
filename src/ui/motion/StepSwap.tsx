/**
 * One step of a flow at a time (signup, admission): a new `stepKey` fades the
 * old step out (`fast`) and the new one in with a rise (`normal`); under reduced
 * motion, the 100 ms fade alone (`presets.ts`).
 */
import React, { type ReactNode } from "react";
import type { StyleProp, ViewStyle } from "react-native";
import Animated from "react-native-reanimated";
import { stepEntering, stepExiting } from "./presets";
import { useReducedMotion } from "./reducedMotion";

export interface StepSwapProps {
  /** The current step. A change swaps the content. */
  stepKey: string | number;
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
}

export function StepSwap({ stepKey, children, style }: StepSwapProps) {
  const reduced = useReducedMotion();
  return (
    <Animated.View
      key={stepKey}
      style={style}
      entering={stepEntering(reduced)}
      exiting={stepExiting(reduced)}
    >
      {children}
    </Animated.View>
  );
}
