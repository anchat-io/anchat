/**
 * CallKeepService — shared types + platform-agnostic interface.
 *
 * Split out so the iOS implementation (`CallKeepService.ios.ts`, which imports
 * the real react-native-callkeep / react-native-voip-push-notification native
 * modules) and the Android no-op stub (`CallKeepService.android.ts`) share one
 * contract. Importers use `from "../native/CallKeepService"`; Metro resolves the
 * platform file at runtime, TypeScript resolves the `CallKeepService.ts` base.
 *
 * CallKeepService is the iOS CallKit / VoIP-PushKit integration. Android has no
 * CallKit (calling uses CallAudioDriver + notifications), so the Android stub is
 * a faithful no-op — which is exactly what every method already did on Android
 * via its internal `Platform.OS === "ios"` guard before this split.
 */
import { EventEmitter } from "@/shared/EventEmitter";
import type { CallEndReason } from "../types/CallTypes";
import type { NativeDeclineOutcome } from "../managers/nativeDecline";
import type { NativeRing } from "./callKitRing";

export interface CallKeepConfig {
  appName: string;
  imageName?: string;
  ringtoneSound?: string;
  includesCallsInRecents?: boolean;
  supportsVideo?: boolean;
  maximumCallGroups?: number;
  maximumCallsPerCallGroup?: number;
}

/**
 * The `callEnded` event: the native surface's call `callId` is over. `ringEnd` says the other
 * side ended its ring (a ring's end from its push, judged against the call's caller): `own` when
 * the seal is under this account's own ring key, which only another device of the account that
 * answered sends. Without it the end is the native surface's own (CallKit's End). Who ended it
 * decides what the call is kept as: never read as the user's hang-up when the
 * ring was ended from outside.
 */
export interface NativeCallEnded {
  callId: string;
  callUUID: string;
  reason?: string;
  ringEnd?: { own: boolean };
}

/** A Decline of Android's incoming-call notification, as the call manager took it. */
export interface NotificationDeclineTaken {
  /** The ring's call id (a ring posted before the first unlock: opened now). */
  callId: string;
  /** The account the ring is for on this phone, or null when it names none. */
  account: string | null;
  ring: NativeRing;
  outcome: NativeDeclineOutcome;
}

/**
 * Public contract both platform implementations satisfy. Extends EventEmitter so
 * subscribers (`.on("incomingCall", …)` etc.) keep working on both platforms
 * (the Android stub simply never emits the iOS events).
 */
export interface ICallKeepService extends EventEmitter {
  initialize(config: CallKeepConfig): Promise<string | null>;
  /**
   * Replay any user action stashed while JS was dead (Android: the persisted
   * incoming-call notification action; iOS: no-op — PushKit/CallKit replays
   * arrive via the async native bridge instead). MUST be called only after
   * ALL callKeep + CallManager listeners are wired: it synchronously seats
   * calls and emits callAnswered, and emits into zero listeners are lost.
   */
  flushPendingCallActions(): Promise<void>;
  /**
   * Decline the ring a Decline of Android's incoming-call notification names, from its payload
   * (the ledger's entry): the call manager's decline, whether or not the call is seated. Null
   * when the payload names no ring this phone can read (said by name). iOS: null (CallKit's End
   * is its own path).
   */
  declineFromNotification(payloadJson: string): Promise<NotificationDeclineTaken | null>;
  /**
   * Drain and DISCARD any persisted pending call action WITHOUT handling it.
   * Called on a non-cold-start init (an account switch within a live process):
   * a persisted action is a cold-start artifact for the previous session, and
   * replaying it would seat a phantom call on the new account. iOS: no-op.
   */
  discardPendingCallActions(): Promise<void>;
  /**
   * Replay the persisted action only when it is for `callId`, the call this account's live
   * manager holds now; drop any other. For an init that is not the process's first but follows
   * a ring: Android swiping the app away ends its React tree, not its JS, so the Accept tapped on
   * the heads-up was persisted while no listener lived, and was discarded as an account
   * switch's leftover (the call had to be accepted twice). iOS: no-op.
   */
  flushPendingCallActionFor(callId: string): Promise<void>;
  /**
   * The call id of this launch of the app for a ringing call while it is unsettled (Android,
   * `CallLaunch.kt`), or null. Read before a replay, so the replay settles that launch and no
   * other. iOS: null (CallKit owns its incoming call; no such launch).
   */
  pendingCallLaunchId(): string | null;
  /**
   * The persisted action of the call launch `callId` has been replayed (or there was none): the
   * launch is settled and the App Lock gates as normal again (Android, `CallLaunch.kt`).
   * `seated`: a call is seated now, whose surface keeps the lock down by its own rule, and the
   * launch's keyguard grant passes to it; otherwise the grant ends too, so a ring that seated
   * nothing never leaves the app over the keyguard. Another call's launch is untouched. iOS:
   * no-op.
   */
  settleCallLaunch(callId: string, seated: boolean): Promise<void>;
  /**
   * Registers the call with the platform's call service and returns the id the
   * service knows it by. iOS: the CallKit UUID, the one of the call already known
   * for `callId` (an incoming call's, a group ring's own) or a new one for an
   * outgoing call; the iOS audio module names calls by it. Null when the call has
   * no CallKit call and `callId` is no CallKit UUID (a group call's id): refused,
   * and said in the log. Android: `callId`.
   */
  startCall(callId: string, calleeName: string, hasVideo?: boolean): string | null;
  /**
   * `ringId`: a group ring's invitation. iOS shows each ring of a
   * group call under a CallKit UUID of its own (callKitRing.ts); Android keys
   * its notification by the call id and ignores it.
   */
  presentIncomingCall(payload: {
    callId: string;
    callerName?: string;
    isVideo: boolean;
    ringId?: string | null;
  }): string;
  /**
   * Android: start the camera/microphone foreground service so a call keeps
   * capturing while backgrounded (Android 14+ blocks bg capture without a
   * matching-typed FGS). Must be called BEFORE getUserMedia, while foregrounded.
   * iOS: no-op (CallKit owns the audio session; there is no camera-bg path).
   */
  startCallMediaService(payload: { isVideo: boolean }): void;
  /** Stop the call-media foreground service (Android); no-op on iOS. */
  stopCallMediaService(): void;
  /**
   * Android: arm/disarm system Picture-in-Picture auto-enter for an active call
   * (API 31+, always present at minSdk 34) — leaving the app shrinks the call
   * Activity into a floating PiP window. true on connect, false on end. isVideo
   * picks the PiP window shape (video → portrait 3:4, audio → square 1:1).
   * iOS: no-op (the RTCView `iosPIP` prop drives iOS PiP natively).
   */
  setPipEnabled(enabled: boolean, isVideo: boolean): void;
  /**
   * Android: expand out of an active PiP window (call ended while in PiP) so the
   * floating window closes. No-op if not in PiP. iOS: no-op.
   */
  exitPip(): void;
  /**
   * Android: arm the NATIVE PiP overlay for an active call — shown while in PiP,
   * rendered/timed by native code so it works while the Activity is paused
   * (React doesn't re-render in PiP). With a remote video track (`streamUrl` =
   * remote MediaStream toURL()) it renders live video via a native
   * SurfaceViewRenderer; otherwise an avatar + duration timer. iOS: no-op
   * (native iosPIP renders the remote video directly).
   */
  armPipOverlay(payload: { name: string; startedAtMs: number; streamUrl?: string }): void;
  /** Android: update the remote-stream tag on the live PiP overlay. iOS: no-op. */
  updatePipStream(streamUrl?: string): void;
  /**
   * Android: the seated call holds (true) / releases (false) the grant to show
   * OVER the keyguard. Held on every incoming RINGING, released on call end;
   * `false` releases the current call's grant only (a launch not seated yet ends
   * by its own facts, natively). iOS: no-op (CallKit owns the locked incoming-call
   * surface).
   */
  setShowWhenLocked(enabled: boolean): void;
  /** Android: remove the native PiP overlay (call end). iOS: no-op. */
  disarmPipOverlay(): void;
  /**
   * Android: stop the native incoming-call ring (CallRingtonePlayer), whichever
   * call owns it — started when the FSI notification was posted while
   * backgrounded/locked, or by startIncomingCallRing. Called from
   * the audio driver's stopTone (RINGING→CONNECTING / end) for the overlay-accept
   * path, which does not flow through the native cancel chokepoint. iOS: no-op
   * (CallKit owns the ring).
   */
  stopIncomingCallRing(): void;
  /**
   * Android: start the native incoming-call ring (CallRingtonePlayer) — the
   * SINGLE ring source for JS-alive incoming calls (foreground overlay AND
   * backgrounded-alive). Idempotent with the ntfy-push path. Replaces the old
   * InCallManager ring that double-sourced the native player. `callId` becomes
   * the ring's owner: no other call's cancel stops it. iOS: no-op (CallKit owns
   * the ring).
   */
  startIncomingCallRing(callId: string): void;
  reportOutgoingConnecting(callId: string): void;
  reportCallConnected(callId: string): void;
  reportCallEnded(callId: string, reason: CallEndReason): void;
  endCall(callId: string): void;
  endAllCalls(): void;
  setOnHold(callId: string, onHold: boolean): void;
  setMuted(callId: string, muted: boolean): void;
  updateDisplay(callId: string, displayName: string, handle?: string): void;
  /**
   * The `call.ring` opened after the first unlock names (`rHash`) a ring the phone
   * reported as "Incoming call" before it could open it: that call is `callId` from now on, named.
   * iOS: CallKit's call; Android: the locked ring is opened by the app itself (false).
   */
  adoptLockedRing(rHash: string, callId: string, callerUserId: string, callerName: string): boolean;
  /**
   * A ring's end from its push, opened in the app (iOS `ring.end`; Android ends it natively):
   * ends the ringing call only when its id and its caller are the seal's, or the seal is this
   * account's own.
   */
  endRingFromPush(ring: {
    callId: string;
    /** The seal's ring id: a group ring's invitation, "" for a 1:1 ring. */
    ringId: string;
    callerUserId: string;
    ownDevice: boolean;
  }): boolean;
  checkAudioSession(): Promise<boolean>;
  getVoIPToken(): string | null;
  hasActiveCalls(): boolean;
  cleanup(): void;
}
