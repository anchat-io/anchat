/**
 * expo-haptics, recorded. The native module cannot load under Node;
 * the motion specs need to see WHICH call a haptic role made, and when. Every call
 * is pushed onto `__calls` as `[name, argument]` and resolves; `__failNext(error)`
 * makes the next call reject, for the "a failed haptic is logged by name" case.
 *
 * The enums carry the installed library's string values
 * (node_modules/expo-haptics/build/Haptics.types.d.ts); motion-primitives.test.ts
 * holds the Android constants the app uses to that file, not to this stub.
 */
const calls = [];
let failNext = null;

function record(name) {
  return arg => {
    calls.push([name, arg]);
    if (failNext) {
      const error = failNext;
      failNext = null;
      return Promise.reject(error);
    }
    return Promise.resolve();
  };
}

module.exports = {
  __calls: calls,
  __failNext: error => {
    failNext = error;
  },
  selectionAsync: record("selectionAsync"),
  impactAsync: record("impactAsync"),
  notificationAsync: record("notificationAsync"),
  performAndroidHapticsAsync: record("performAndroidHapticsAsync"),
  ImpactFeedbackStyle: {
    Light: "light",
    Medium: "medium",
    Heavy: "heavy",
    Soft: "soft",
    Rigid: "rigid",
  },
  NotificationFeedbackType: { Success: "success", Warning: "warning", Error: "error" },
  AndroidHaptics: {
    Confirm: "confirm",
    Reject: "reject",
    Gesture_Start: "gesture-start",
    Gesture_End: "gesture-end",
    Toggle_On: "toggle-on",
    Toggle_Off: "toggle-off",
    Clock_Tick: "clock-tick",
    Context_Click: "context-click",
    Drag_Start: "drag-start",
    Keyboard_Tap: "keyboard-tap",
    Keyboard_Press: "keyboard-press",
    Keyboard_Release: "keyboard-release",
    Long_Press: "long-press",
    Virtual_Key: "virtual-key",
    Virtual_Key_Release: "virtual-key-release",
    No_Haptics: "no-haptics",
    Segment_Tick: "segment-tick",
    Segment_Frequent_Tick: "segment-frequent-tick",
    Text_Handle_Move: "text-handle-move",
  },
};
