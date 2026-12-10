/**
 * anchat-background-task — time from the OS to finish work already on its way
 * when the app leaves the screen.
 *
 * iOS suspends an app a few seconds after it goes to the background. Asked
 * first (`beginBackgroundTime`), it grants about half a minute, and the outbox
 * uses it to land what the user just did — a message, a member added and the
 * keys owed to them — instead of leaving it for the next time the phone is
 * opened.
 *
 * Android keeps the process, but React Native stops its JS timers once the app
 * is behind and no headless task runs: every wait the outbox makes stood still
 * until the app was opened again. There the time is a headless task
 * (`AnchatBackgroundTime`, held by the module's service) that lasts until its
 * id is ended here.
 */
import { AppRegistry, Platform } from "react-native";

interface NativeAnchatBackgroundTask {
  begin(name: string): Promise<string>;
  /** iOS only: Android's time is ended on this side (`endBackgroundTime`). */
  end?(id: string): boolean;
  /** iOS only. */
  remainingSeconds?(): Promise<number>;
  /** iOS: the `onExpire` report of a task iOS ended at its deadline. */
  addListener?(event: "onExpire", cb: (e: { id?: unknown }) => void): { remove(): void };
}

/** The headless task that holds Android's time (AnchatBackgroundTimeService.TASK_NAME). */
const BACKGROUND_TIME_TASK = "AnchatBackgroundTime";

/** Android: the held tasks, by id, and how to end each. */
const releases = new Map<string, () => void>();
/** Android: ids ended before their task started, so it ends the moment it does. */
const endedEarly = new Set<string>();
const ENDED_EARLY_CAP = 32;

/** The task's body: nothing but waiting for its id to be ended. */
function holdUntilEnded(data: unknown): Promise<void> {
  const id = (data as { id?: unknown } | null)?.id;
  if (typeof id !== "string" || endedEarly.delete(id)) return Promise.resolve();
  return new Promise<void>(resolve => releases.set(id, resolve));
}

function loadNative(): NativeAnchatBackgroundTask | null {
  if (Platform.OS !== "ios" && Platform.OS !== "android") return null;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { requireNativeModule } = require("expo");
  const module = requireNativeModule("AnchatBackgroundTask") as NativeAnchatBackgroundTask;
  // Registered before the first start can reach it.
  if (Platform.OS === "android") {
    AppRegistry.registerHeadlessTask(BACKGROUND_TIME_TASK, () => holdUntilEnded);
  }
  return module;
}

let native: NativeAnchatBackgroundTask | null | undefined;

/**
 * Ask for background time. Resolves to the task's id, or `null` where there is
 * nothing to ask. REJECTS when it cannot be had — the OS declined
 * (`E_BG_DENIED`: iOS has no time left, Android no longer lets the app start
 * work from behind), or this binary was built without the module — so the
 * caller says so in its log instead of believing it has time it does not.
 */
export async function beginBackgroundTime(name: string): Promise<string | null> {
  if (native === undefined) native = loadNative();
  if (!native) return null;
  return native.begin(name);
}

/** Give the time back. Every `beginBackgroundTime` id must reach this. */
export function endBackgroundTime(id: string): void {
  if (Platform.OS === "android") {
    const release = releases.get(id);
    if (release) {
      releases.delete(id);
      release();
      return;
    }
    if (endedEarly.size >= ENDED_EARLY_CAP) {
      const oldest = endedEarly.values().next().value;
      if (oldest !== undefined) endedEarly.delete(oldest);
    }
    endedEarly.add(id);
    return;
  }
  native?.end?.(id);
}

/**
 * Seconds iOS says remain, for the log — or `"foreground"`, or `null` off iOS.
 *
 * Three answers, not one number: while the app is still on screen iOS reports
 * a "suitably large" value (DBL_MAX), which is no measurement at all, and
 * logged as a number it read as 1.8e308 seconds of background time.
 */
export async function backgroundSecondsRemaining(): Promise<number | "foreground" | null> {
  if (Platform.OS !== "ios") return null;
  if (native === undefined) native = loadNative();
  if (!native?.remainingSeconds) return null;
  const seconds = await native.remainingSeconds();
  return Number.isFinite(seconds) && seconds < 1e6 ? seconds : "foreground";
}

/**
 * Hear iOS end a task at its deadline (`onExpire`, sent by the module's expiration handler, which
 * has already ended it): the work that held it learns its time is over. Only a report, and only if
 * JavaScript still runs before the suspension; a holder bounds itself as well. Nothing off iOS.
 * Returns the unsubscribe.
 */
export function onBackgroundTimeExpired(cb: (id: string) => void): () => void {
  if (Platform.OS !== "ios") return () => undefined;
  if (native === undefined) native = loadNative();
  const sub = native?.addListener?.("onExpire", e => {
    if (typeof e?.id === "string") cb(e.id);
  });
  return () => sub?.remove();
}
