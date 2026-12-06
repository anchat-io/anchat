/**
 * Keeps reanimated's `ReduceMotion.System` on the OS's setting while the app
 * runs (`reducedMotionSetting.ts` says why it would not otherwise). Mount once,
 * at the root (AppProviders).
 *
 * `ReducedMotionConfig` is reanimated's public way to set the value
 * (`ReducedMotionManager.setEnabled`); it logs one line in development when it
 * first mounts ("Reduced motion setting is overwritten…").
 */
import React from "react";
import { ReducedMotionConfig, ReduceMotion } from "react-native-reanimated";
import { useReducedMotion } from "./reducedMotionSetting";

export function ReducedMotionSync() {
  const reduced = useReducedMotion();
  return <ReducedMotionConfig mode={reduced ? ReduceMotion.Always : ReduceMotion.Never} />;
}
