/**
 * The call screen's and the in-app ring's reads of Screenshot Block during a call: the guard's
 * decision for the call (`CallScreenshotGuard`) and the native block's state (the bridge).
 */
import { useSyncExternalStore } from "react";
import {
  callScreenshotDecision,
  subscribeCallScreenshotDecision,
  type CallScreenshotDecision,
} from "../callScreenshotGuard";
import {
  screenCaptureState,
  subscribeScreenCapture,
  type ScreenCaptureState,
} from "../ScreenCaptureBridge";

export function useCallScreenshotState(): {
  decision: CallScreenshotDecision | null;
  capture: ScreenCaptureState;
} {
  const decision = useSyncExternalStore(
    subscribeCallScreenshotDecision,
    callScreenshotDecision,
    callScreenshotDecision,
  );
  const capture = useSyncExternalStore(
    subscribeScreenCapture,
    screenCaptureState,
    screenCaptureState,
  );
  return { decision, capture };
}
