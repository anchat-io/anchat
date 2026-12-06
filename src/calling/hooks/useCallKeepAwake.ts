import { useEffect } from "react";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import { useCallStore, type CallStore } from "../state/callStore";
import { CallState } from "../types/CallTypes";
import { logger } from "@/infrastructure/logger";

/** One tag for the call's hold, so it never releases another feature's. */
export const CALL_KEEP_AWAKE_TAG = "call-video";

/**
 * The phases in which the call has media, or is setting it up. Not ringing, not
 * ended, and not ON_HOLD: a held call shows no live video, so the OS idle timer
 * may turn the screen off again.
 */
const LIVE_STATES: ReadonlySet<string> = new Set([
  CallState.CONNECTING,
  CallState.CONNECTED,
  CallState.RECONNECTING,
]);

/**
 * Should the screen stay on? A live call with video on either side: nobody
 * touches the screen during a video call, so the OS idle timer turned it off
 * about every minute. A voice call keeps the OS proximity behaviour.
 */
export function shouldKeepScreenAwake(
  callState: string,
  localVideoOn: boolean,
  remoteVideoOn: boolean,
): boolean {
  return LIVE_STATES.has(callState) && (localVideoOn || remoteVideoOn);
}

/**
 * Hold the screen awake while `shouldKeepScreenAwake`, from the same call store
 * the call UI reads. Released the moment either fact ends and on unmount.
 */
export function useCallKeepAwake(): void {
  const hold = useCallStore((s: CallStore) =>
    shouldKeepScreenAwake(s.callState, s.isVideoEnabled, s.remoteVideoEnabled),
  );
  useEffect(() => {
    if (!hold) return undefined;
    activateKeepAwakeAsync(CALL_KEEP_AWAKE_TAG).catch(err => {
      logger.warn("call.keep_awake_failed", { err: String(err) });
    });
    return () => {
      deactivateKeepAwake(CALL_KEEP_AWAKE_TAG).catch(err => {
        logger.warn("call.keep_awake_release_failed", { err: String(err) });
      });
    };
  }, [hold]);
}
