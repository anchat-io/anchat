/**
 * Why a busy button keeps its width (`BusyLabel`).
 *
 * The label is always laid out: busy only fades it to 0, never removes it,
 * hides it with `display`, or takes it out of the flow. The spinner sits in a
 * slot laid over the box (`position: absolute`, centred), so it adds nothing to
 * the box's size. The box is therefore exactly the label's size in both states.
 */
import type { ViewStyle } from "react-native";

export const BUSY_LABEL_LAYOUT = {
  box: { alignItems: "center", justifyContent: "center" } satisfies ViewStyle,
  label: { alignItems: "center", justifyContent: "center" } satisfies ViewStyle,
  spinnerSlot: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: "center",
    justifyContent: "center",
  } satisfies ViewStyle,
} as const;

/**
 * The label's and the spinner's opacity at `progress` of the swap (0 the label,
 * 1 the spinner). Opacity only: nothing in the box changes size.
 */
export function busyLabelOpacity(progress: number): { label: number; spinner: number } {
  "worklet";
  return { label: 1 - progress, spinner: progress };
}
