/**
 * useKeyboardHeight Hook
 *
 * The keyboard's height as react-native-keyboard-controller's native observer
 * reports it: the same observer that drives the chat's KeyboardAvoidingView on
 * both platforms. One source, so the composer's own padding (iOS) and
 * the lift under it can never disagree about whether a keyboard is up.
 *
 * Not React Native's `Keyboard` events: on iOS they carry the keyboard's frame
 * converted into the key window, which is a zero rect while the scene is in the
 * background (`RCTKeyWindow()` is nil there), and on Android they are derived
 * from the app window's layout passes, which edge to edge never resizes.
 *
 * Every event that ends a transition is read, not only the `will` ones: on
 * Android the library's own resynchronisation (`syncKeyboardPosition`, when the
 * window's insets disagree with what it last reported) emits only
 * `keyboardDidShow` / `keyboardDidHide`.
 */

import { useEffect, useState } from "react";
import { AppState } from "react-native";
import { KeyboardController, KeyboardEvents } from "react-native-keyboard-controller";

interface UseKeyboardHeightReturn {
  keyboardHeight: number;
}

/**
 * Starts at 0, never at the library's last word: `KeyboardController.isVisible()` turns false
 * only on `keyboardDidHide`, and a screen that has just mounted has no field of its own focused
 * (the next keyboard it has is announced by an event). On the app's return it reads the
 * library's word again, the one moment an event can have been missed (as
 * `ComposerLift` does).
 * MUTATION: the first state read from `KeyboardController` — a stale "visible" on mount.
 */
export function useKeyboardHeight(): UseKeyboardHeightReturn {
  const [keyboardHeight, setKeyboardHeight] = useState(0);

  useEffect(() => {
    const subscriptions = [
      KeyboardEvents.addListener("keyboardWillShow", e => setKeyboardHeight(e.height)),
      KeyboardEvents.addListener("keyboardDidShow", e => setKeyboardHeight(e.height)),
      KeyboardEvents.addListener("keyboardWillHide", () => setKeyboardHeight(0)),
      KeyboardEvents.addListener("keyboardDidHide", () => setKeyboardHeight(0)),
    ];
    const appState = AppState.addEventListener("change", next => {
      if (next !== "active") return;
      setKeyboardHeight(KeyboardController.isVisible() ? KeyboardController.state().height : 0);
    });
    return () => {
      subscriptions.forEach(sub => sub.remove());
      appState.remove();
    };
  }, []);

  return {
    keyboardHeight,
  };
}
