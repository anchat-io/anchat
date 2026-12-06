/**
 * Lifts the chat's composer (or its search bar) above the keyboard.
 *
 * The box sits at the bottom of the screen (the composer slot), so the lift is the
 * keyboard's height itself: `max(0, keyboardHeight + offset)` while a keyboard is
 * up, 0 otherwise. For the composer `offset` closes the excess of its constant
 * bottom padding on both platforms (see ChatInput). It
 * is positive on an iPhone with no home indicator (padding 4 < 16), hence the gate.
 * 0 for the search bar.
 *
 * iOS: the provider's UI-thread height, frame by frame, as on Android, into an
 * empty spacer under the composer. The lift used to be React state animated with
 * `LayoutAnimation` from the JS events: a JS event arrives after the keyboard has
 * started, so the composer trailed the keyboard (iPhone 13).
 * The spacer answers the finding that made it React state: leaving the
 * chat with the keyboard up and coming back by a notification's tap left the box
 * raised by the keyboard's height (346 pt on the XR) with no keyboard on screen,
 * every keyboard value 0 (the library's events, its state, the provider's
 * UI-thread height, our own worklet's padding) while the view kept the padding it
 * had before the app was left. The view held a stale value, not the values, so
 * the spacer is a new view at every return to the foreground (its `key`): a new
 * view takes the worklet's current value. It has no children, so nothing of the
 * composer is remounted. The offset is scaled by the keyboard's progress, so a
 * positive one (an iPhone with no home indicator: padding 4 < 16) is 0 at rest.
 *
 * Android: the provider's UI-thread height, frame by frame
 * (`useReanimatedKeyboardAnimation`), only while the events say a keyboard is up.
 * On a Pixel the lift is right.
 */

import React, { useEffect, useState } from "react";
import { AppState, Platform, View, type LayoutChangeEvent } from "react-native";
import {
  KeyboardController,
  KeyboardEvents,
  useReanimatedKeyboardAnimation,
} from "react-native-keyboard-controller";
import Animated, { useAnimatedStyle, useSharedValue } from "react-native-reanimated";

interface Props {
  /** Added to the keyboard's height (negative: lift less). */
  offset: number;
  onLayout?: (e: LayoutChangeEvent) => void;
  children: React.ReactNode;
}

export function ComposerLift(props: Props) {
  return Platform.OS === "ios" ? <IosLift {...props} /> : <AndroidLift {...props} />;
}

function IosLift({ offset, onLayout, children }: Props) {
  // `height` is negative while a keyboard is up (keyboard-controller's sign). No gate on the JS
  // events: a busy JS thread would hold the spacer at 0 while the keyboard rises,
  // and `-height + offset * progress` is already 0 at rest.
  const { height, progress } = useReanimatedKeyboardAnimation();
  const [spacerEpoch, setSpacerEpoch] = useState(0);

  useEffect(() => {
    const appState = AppState.addEventListener("change", next => {
      if (next !== "active") return;
      setSpacerEpoch(epoch => epoch + 1);
    });
    return () => appState.remove();
  }, []);

  const spacer = useAnimatedStyle(
    () => ({ height: Math.max(0, -height.value + offset * progress.value) }),
    [offset],
  );
  return (
    <View onLayout={onLayout}>
      {children}
      <Animated.View key={spacerEpoch} style={spacer} />
    </View>
  );
}

function AndroidLift({ offset, onLayout, children }: Props) {
  // `height` is negative while a keyboard is up (keyboard-controller's sign).
  const { height } = useReanimatedKeyboardAnimation();
  const shown = useSharedValue(0);

  useEffect(() => {
    const subscriptions = [
      KeyboardEvents.addListener("keyboardWillShow", () => {
        shown.value = 1;
      }),
      KeyboardEvents.addListener("keyboardDidShow", () => {
        shown.value = 1;
      }),
      KeyboardEvents.addListener("keyboardDidHide", () => {
        shown.value = 0;
      }),
    ];
    const appState = AppState.addEventListener("change", next => {
      if (next === "active") shown.value = KeyboardController.isVisible() ? 1 : 0;
    });
    return () => {
      subscriptions.forEach(sub => sub.remove());
      appState.remove();
    };
  }, [shown]);

  const lift = useAnimatedStyle(
    () => ({ paddingBottom: shown.value === 1 ? Math.max(0, -height.value + offset) : 0 }),
    [offset],
  );
  return (
    <Animated.View style={lift} onLayout={onLayout}>
      {children}
    </Animated.View>
  );
}
