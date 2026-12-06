/**
 * anchat-background-task — time from iOS to finish work already on its way
 * when the app leaves the screen.
 *
 * iOS suspends an app a few seconds after it goes to the background. Asked
 * first (`beginBackgroundTime`), it grants about half a minute, and the outbox
 * uses it to land what the user just did — a message, a member added and the
 * keys owed to them — instead of leaving it for the next time the phone is
 * opened.
 *
 * iOS only. Android keeps a backgrounded app's JavaScript running for a while
 * on its own, so there is nothing to ask for there: `null`, not an error.
 */
import { Platform } from "react-native";

interface NativeAnchatBackgroundTask {
  begin(name: string): Promise<string>;
  end(id: string): boolean;
  remainingSeconds(): Promise<number>;
}

function loadNative(): NativeAnchatBackgroundTask | null {
  if (Platform.OS !== "ios") return null;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { requireNativeModule } = require("expo");
  return requireNativeModule("AnchatBackgroundTask") as NativeAnchatBackgroundTask;
}

let native: NativeAnchatBackgroundTask | null | undefined;

/**
 * Ask for background time. Resolves to the task's id, or `null` where there is
 * nothing to ask (Android). REJECTS on iOS when it cannot be had — iOS declined
 * (`E_BG_DENIED`), or this binary was built without the module — so the caller
 * says so in its log instead of believing it has time it does not.
 */
export async function beginBackgroundTime(name: string): Promise<string | null> {
  if (native === undefined) native = loadNative();
  if (!native) return null;
  return native.begin(name);
}

/** Give the time back. Every `beginBackgroundTime` id must reach this. */
export function endBackgroundTime(id: string): void {
  native?.end(id);
}

/**
 * Seconds iOS says remain, for the log — or `"foreground"`, or `null` off iOS.
 *
 * Three answers, not one number: while the app is still on screen iOS reports
 * a "suitably large" value (DBL_MAX), which is no measurement at all, and
 * logged as a number it read as 1.8e308 seconds of background time.
 */
export async function backgroundSecondsRemaining(): Promise<number | "foreground" | null> {
  if (native === undefined) native = loadNative();
  if (!native) return null;
  const seconds = await native.remainingSeconds();
  return Number.isFinite(seconds) && seconds < 1e6 ? seconds : "foreground";
}
