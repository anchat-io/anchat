/**
 * A live call's steady tick, for what must keep happening while the call is
 * shown in picture-in-picture or the app is behind another one: a group call's
 * heartbeat (meshCalls.ts).
 *
 * Android: React Native's JS timers stop while the Activity is paused
 * (JavaTimerManager drops its frame callback on onHostPause), and PiP is a
 * paused Activity — a setInterval heartbeat never beat there, and the server
 * left the device SILENT after 90 s. The tick comes from
 * the native CallTicker (anchat-ntfy), a main-looper Handler, as an event; JS
 * runs on events while paused. A build without it throws here.
 *
 * iOS: RCTTiming keeps firing in the background (an NSTimer once the app is
 * backgrounded), and a call keeps the process running, so a JS interval is the
 * tick.
 */

import { Platform } from "react-native";
import { startNtfyCallTicker } from "anchat-ntfy";
import { logger } from "@/infrastructure/logger";

/** Start ticking every `intervalMs`; the answer stops it. */
export function startCallTick(intervalMs: number, onTick: () => void): () => void {
  if (Platform.OS === "android") {
    const stop = startNtfyCallTicker(intervalMs, onTick, err =>
      logger.error("call.tick_native_failed", { error: String(err) }),
    );
    if (!stop) {
      throw new Error("[callTick] anchat-ntfy is absent on Android: nothing would tick in PiP");
    }
    return stop;
  }
  const timer = setInterval(onTick, intervalMs);
  return () => clearInterval(timer);
}
