/**
 * TouchRevealProvider — owns the master preference and the global
 * hold-and-slide peek gesture.
 *
 * When `enabled` is true, an invisible gesture detector wraps the entire app
 * tree. It uses `Gesture.Pan().activateAfterLongPress(...)` so quick taps
 * still flow through to children (open chat, fire alerts, etc), but holding
 * a finger ~250ms then sliding activates a feathered spotlight that follows
 * the finger. Releasing the finger restores the shielded state.
 *
 * Every PrivacyShield reads the SharedValues exposed here and decides its
 * own opacity based on its measured center vs. the live finger position.
 */

import React, { createContext, ReactNode, useContext, useEffect, useMemo } from "react";
import { StyleSheet, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import { useSharedValue, type SharedValue } from "react-native-reanimated";
import { useTouchReveal } from "./hooks/useTouchReveal";

/** Spotlight reveal radius (px) and feathered edge width (px). */
const SPOTLIGHT_RADIUS = 110;
const SPOTLIGHT_FEATHER = 30;

/**
 * How far the finger has to move (in points) before the peek pan claims the
 * gesture and starts revealing content.
 *
 * The peek deliberately uses pure movement-based activation (NOT
 * `activateAfterLongPress`) so it never preempts any in-app long-press
 * handler. A user holding still on a message bubble will still get
 * MessageBubble's 300ms context menu; a user holding still on a chat row
 * will still get LongPressChatRow's 500ms action sheet — because peek
 * never activates without movement.
 *
 * Once the user starts sliding past this threshold, the peek pan claims
 * the responder and follows the finger. The threshold is generous enough
 * to swallow accidental jitter from a tap, but small enough that a
 * deliberate "look around" slide registers immediately.
 */
const PEEK_MIN_DISTANCE = 22;

interface TouchRevealContextValue {
  enabled: boolean;
  fingerX: SharedValue<number>;
  fingerY: SharedValue<number>;
  /** 0 or 1 — using a number so it works inside Reanimated worklets. */
  isPeeking: SharedValue<number>;
  radius: number;
  feather: number;
}

const TouchRevealContext = createContext<TouchRevealContextValue | null>(null);

export function useTouchRevealContext(): TouchRevealContextValue | null {
  return useContext(TouchRevealContext);
}

interface ProviderProps {
  children: ReactNode;
}

export function TouchRevealProvider({ children }: ProviderProps) {
  const { enabled } = useTouchReveal();

  const fingerX = useSharedValue(-9999);
  const fingerY = useSharedValue(-9999);
  const isPeeking = useSharedValue(0);

  // When the master toggle goes off, clear any in-flight peek state so
  // shields don't sit half-revealed.
  useEffect(() => {
    if (!enabled) {
      isPeeking.value = 0;
      fingerX.value = -9999;
      fingerY.value = -9999;
    }
  }, [enabled, isPeeking, fingerX, fingerY]);

  const value = useMemo<TouchRevealContextValue>(
    () => ({
      enabled,
      fingerX,
      fingerY,
      isPeeking,
      radius: SPOTLIGHT_RADIUS,
      feather: SPOTLIGHT_FEATHER,
    }),
    [enabled, fingerX, fingerY, isPeeking],
  );

  // Global slide-to-peek gesture. Activates purely on movement (after the
  // user has dragged past `PEEK_MIN_DISTANCE`), NOT on a stationary long
  // press — that way an idle finger on a message bubble triggers the
  // bubble's own context menu instead of being swallowed here. Quick taps
  // don't move enough to trigger; a deliberate slide does.
  const peekGesture = useMemo(
    () =>
      Gesture.Pan()
        .enabled(enabled)
        .minDistance(PEEK_MIN_DISTANCE)
        .onStart(e => {
          "worklet";
          isPeeking.value = 1;
          fingerX.value = e.absoluteX;
          fingerY.value = e.absoluteY;
        })
        .onChange(e => {
          "worklet";
          fingerX.value = e.absoluteX;
          fingerY.value = e.absoluteY;
        })
        .onFinalize(() => {
          "worklet";
          isPeeking.value = 0;
        }),
    [enabled, fingerX, fingerY, isPeeking],
  );

  return (
    <TouchRevealContext.Provider value={value}>
      <GestureDetector gesture={peekGesture}>
        <View style={styles.root} collapsable={false}>
          {children}
        </View>
      </GestureDetector>
    </TouchRevealContext.Provider>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
});
