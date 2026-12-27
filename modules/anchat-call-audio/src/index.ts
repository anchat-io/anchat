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
 * Every call names the call by its CallKit UUID, the one the CallKeep service
 * started or presented it under (a group ring's is not its call id). The native
 * side keeps each call's audio from CallKit's start or answer to CallKit's end:
 * JavaScript never ends a call here. Said before CallKit started the call, an
 * attribute is kept and applies when it does.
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
  prepare(callUUID: string, isVideo: boolean): void;
  setRoute(callUUID: string, route: WantedCallRoute): void;
  startRingback(callUUID: string): void;
  stopRingback(callUUID: string): void;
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
 * The call's type (video defaults to the speaker, voice to the earpiece); the
 * session is configured for it without being activated. Safe to repeat.
 */
export function prepareCallAudio(callUUID: string, isVideo: boolean): void {
  native().prepare(callUUID, isVideo);
}

/** The route the user (or the call's default) wants; applied now if the session is active. */
export function setCallAudioRoute(callUUID: string, route: WantedCallRoute): void {
  native().setRoute(callUUID, route);
}

/**
 * Loop the outgoing ringback on the call session. Asked before CallKit activated the
 * session, it is remembered and starts on activation.
 */
export function startCallRingback(callUUID: string): void {
  native().startRingback(callUUID);
}

export function stopCallRingback(callUUID: string): void {
  native().stopRingback(callUUID);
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
