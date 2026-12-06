/**
 * anchat-call-audio — the one owner of the iOS audio session during a call. iOS only: Android's call audio is InCallManager's.
 *
 * The native side configures the session once, takes it from CallKit when CallKit
 * activates it (natively, through notifications the callkeep patch posts: no
 * JavaScript is involved, so a call answered from the lock screen after a cold start
 * works before JS runs), owns the speaker/earpiece route, plays the outgoing ringback and
 * tells JavaScript where the audio really goes. It never calls `setActive`.
 * Every call here only enqueues native work, in the order it was made.
 *
 * A build without the module throws at the first call: nothing answers "fine"
 * for "could not ask".
 */

/** The route the call wants. */
export type WantedCallRoute = "speaker" | "earpiece";

/** Where the audio actually goes. */
export type CallAudioOutput =
  "speaker" | "receiver" | "bluetooth" | "headphones" | "carplay" | "other";

/** Sent whenever the real output changes (after the module's own correction ran). */
export interface CallRouteChangedEvent {
  output: CallAudioOutput;
  /** The AVAudioSession route-change reason, or "activated" / "setRoute". */
  reason: string;
}

/** What the route observer did about one route notification of a live call. */
export interface CallRouteDecisionEvent {
  reason: string;
  /** e.g. "adopted-speaker", "toward-wanted", "already-wanted", "reapplied-speaker", "kept". */
  action: string;
  /** The output before the change, from the notification itself ("unknown" when it carried none). */
  previous: CallAudioOutput | "unknown";
  output: CallAudioOutput;
  desired: string;
  category: string;
  mode: string;
  options: number;
}

/** A session call that failed natively. */
export interface CallAudioErrorEvent {
  operation: string;
  message: string;
}

export interface CallAudioSubscription {
  remove(): void;
}

interface NativeAnchatCallAudio {
  prepare(isVideo: boolean): void;
  release(): void;
  setRoute(route: WantedCallRoute): void;
  startRingback(): void;
  stopRingback(): void;
  addListener(
    event: "routeChanged",
    listener: (e: CallRouteChangedEvent) => void,
  ): CallAudioSubscription;
  addListener(
    event: "routeDecision",
    listener: (e: CallRouteDecisionEvent) => void,
  ): CallAudioSubscription;
  addListener(
    event: "audioError",
    listener: (e: CallAudioErrorEvent) => void,
  ): CallAudioSubscription;
}

let nativeModule: NativeAnchatCallAudio | undefined;

/** The native module, loaded on first use: a build without it says so at the call. */
function native(): NativeAnchatCallAudio {
  if (!nativeModule) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { requireNativeModule } = require("expo");
    nativeModule = requireNativeModule("AnchatCallAudio") as NativeAnchatCallAudio;
  }
  return nativeModule;
}

/**
 * A call is starting: record its type (video defaults to the speaker, voice to the
 * earpiece) and configure the session without activating it. Safe to repeat.
 */
export function prepareCallAudio(isVideo: boolean): void {
  native().prepare(isVideo);
}

/** The call is over: forget it and stop watching the route. Idempotent. */
export function releaseCallAudio(): void {
  native().release();
}

/** The route the user (or the call's default) wants; applied now if the session is active. */
export function setCallAudioRoute(route: WantedCallRoute): void {
  native().setRoute(route);
}

/**
 * Loop the outgoing ringback on the call session. Asked before CallKit activated the
 * session, it is remembered and starts on activation.
 */
export function startCallRingback(): void {
  native().startRingback();
}

export function stopCallRingback(): void {
  native().stopRingback();
}

export function onCallRouteChanged(
  listener: (e: CallRouteChangedEvent) => void,
): CallAudioSubscription {
  return native().addListener("routeChanged", listener);
}

export function onCallRouteDecision(
  listener: (e: CallRouteDecisionEvent) => void,
): CallAudioSubscription {
  return native().addListener("routeDecision", listener);
}

export function onCallAudioError(
  listener: (e: CallAudioErrorEvent) => void,
): CallAudioSubscription {
  return native().addListener("audioError", listener);
}
