/**
 * Keyboard avoidance for content inside an `AppModal`.
 *
 * `KeyboardAvoidingView` does NOT work inside a react-native `<Modal>`: the modal
 * is its own window, so the Activity's `adjustResize` never reaches it. Both
 * `behavior="padding"` and `behavior="height"` were tried and left pinned footers
 * sitting underneath the keyboard with their primary button unreachable.
 *
 * Measuring the keyboard directly and lifting the content by that much behaves
 * identically on both platforms inside a modal. Returns the number of pixels the
 * content should shift up — apply it as `marginBottom` on a `flex: 1` wrapper
 * around the scrollable body AND the pinned footer, so the footer rides above the
 * keyboard rather than hiding behind it.
 *
 * The safe-area subtraction matters: `AppModal`'s root already applies
 * `paddingBottom: insets.bottom`, and the reported keyboard height is measured
 * from the screen edge, so without it that inset would be counted twice.
 *
 *   const lift = useModalKeyboardLift();
 *   <AppModal …>
 *     {header}
 *     <View style={{ flex: 1, marginBottom: lift }}>
 *       <ScrollView …>{body}</ScrollView>
 *       {footer}
 *     </View>
 *   </AppModal>
 */

import { useEffect, useState } from "react";
import { Keyboard, Platform } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

export function useModalKeyboardLift(): number {
  const insets = useSafeAreaInsets();
  const [keyboardHeight, setKeyboardHeight] = useState(0);

  useEffect(() => {
    // `will` on iOS so the lift animates in step with the system; Android has no
    // will-phase and only emits `did`.
    const showEvent = Platform.OS === "ios" ? "keyboardWillShow" : "keyboardDidShow";
    const hideEvent = Platform.OS === "ios" ? "keyboardWillHide" : "keyboardDidHide";
    const showSub = Keyboard.addListener(showEvent, e =>
      setKeyboardHeight(e.endCoordinates?.height ?? 0),
    );
    const hideSub = Keyboard.addListener(hideEvent, () => setKeyboardHeight(0));
    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, []);

  // The inset is subtracted on iOS ONLY. There the reported keyboard height is
  // measured from the screen edge and so already covers the home-indicator strip
  // that AppModal's root pads with `paddingBottom: insets.bottom` — without the
  // subtraction that band would be counted twice and the content would sit too
  // high. Android reports the IME height above the navigation bar, so the same
  // subtraction under-lifts by exactly the nav-bar height, which left the pinned
  // footer button half-buried under the keyboard.
  if (keyboardHeight === 0) return 0;
  return Platform.OS === "ios" ? Math.max(0, keyboardHeight - insets.bottom) : keyboardHeight;
}
