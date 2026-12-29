/**
 * CallKeep Service — iOS implementation.
 * Integration with react-native-callkeep for iOS CallKit + react-native-voip-push-notification
 * (PushKit). These native modules are iOS-only and THROW at import on Android (they construct a
 * NativeEventEmitter over a missing native module under bridgeless RN), so this file is the `.ios`
 * platform variant — Metro never bundles it on Android. Shared contract lives in
 * CallKeepService.types.ts; Android gets CallKeepService.android.ts.
 */

import { EventEmitter } from "@/shared/EventEmitter";
import { Platform, AppState, type AppStateStatus } from "react-native";
import RNCallKeep from "react-native-callkeep";
import VoipPushNotification from "react-native-voip-push-notification";
import { CallType, type CallEndReason, type CallInvitePayload } from "../types/CallTypes";
import type { CallKeepConfig, ICallKeepService, NativeCallEnded } from "./CallKeepService.types";
import { CallKitMuteEcho } from "./callKitMuteEcho";
import { logger } from "@/infrastructure/logger";
import { callTag } from "@/infrastructure/logger/callTag";
import { authStore } from "@/state/stores/authStore";
import { beginBackgroundTime, endBackgroundTime } from "anchat-background-task";
import { STALE_INVITE_MS, isStaleInviteAt } from "../managers/constants";
import type { CallManager } from "../managers/CallManager";
import { onShownSettingChanged } from "@/infrastructure/notify/notificationShown";
import { callKitIdentity, callKitRecents } from "./callKitName";
import { DeclinedRings } from "./declinedRings";
import { accountForWakeTag, ringAccountId, ringAccountOf } from "./ringAccount";
import { ringFromWire, ringHash } from "@/data/crypto/v2/ringSeal";
import {
  DIRECT_RING,
  callKitUuidOf,
  reportedUuidOfPush,
  ringFields,
  ringIdOf,
  ringMemoryKey,
  ringOfPush,
  type NativeRing,
} from "./callKitRing";

interface ActiveCall {
  callUUID: string;
  callId: string;
  callerName: string;
  hasVideo: boolean;
  isOutgoing: boolean;
  /**
   * The user answered it on the CallKit surface (or it connected). What tells a
   * Decline from a hang-up when the app holds no call object for the id: an incoming call that was never answered, ended by the user, is
   * a decline.
   */
  answered: boolean;
  /** Which ring it is: a 1:1 call's, or one invitation into a group call. */
  ring: NativeRing;
  /**
   * The account the ring is for on this phone (`ringAccount.ts`: the native mapping of an opened
   * ring, else its tag mapped by JS), when known. Never a wake's claim.
   */
  recipientUserId?: string;
  /** Who rings (the opened ring's caller), when known: a ring's end must name the same one. */
  callerUserId?: string;
  /**
   * A ring the phone could not open before its first unlock (`ring.unopened_locked`): reported
   * under the ring's locked UUID, with hex SHA-256 of its `r`, which the `call.ring` the app opens
   * after the unlock names (`r_hash`). Until then `callId` is the locked UUID.
   */
  lockedRHash?: string;
}

/**
 * A ring CallKit was given, by the UUID it was given under: what maps a CallKit
 * action back to the call and its ring when this service holds no ActiveCall for
 * it — a group ring's UUID is not its call id, so a Decline replayed
 * at a cold start cannot be read as one.
 */
interface RingRecord {
  callUUID: string;
  callId: string;
  ring: NativeRing;
  /** The ring's account on this phone (`ringAccount.ts`), null until known or when unmapped. */
  recipientUserId: string | null;
  /** Who rang, as the opened seal said (the push's payload); null when not known. */
  callerUserId?: string | null;
}

/**
 * How long a ring's end that found no ring is remembered: the ring window and its
 * slack — a ring that arrives later than that never rings anyway.
 */
const ENDED_BEFORE_RING_MS = 90_000;

/** How many declined calls are remembered (see `declined`). */
const DECLINED_IDS_MAX = 32;
/** How many rings CallKit was given are remembered (see `rings`). */
const RINGS_MAX = 32;
/** A CallKit UUID as `NSUUID(uuidString:)` reads it: 8-4-4-4-12 hex digits. */
const CALLKIT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** How long a group ring's decline is driven to the server inside background time (iOS grants ~30 s). */
const DECLINE_DELIVERY_BACKGROUND_MS = 25_000;
/** The same without background time: what iOS gives an app before it suspends it. */
const DECLINE_DELIVERY_FOREGROUND_MS = 5_000;

// CXCallEndedReason.failed — used to silently clear ghost native calls in
// sweepStaleNativeCalls (mirrors RNCallKeep CONSTANTS.END_CALL_REASONS.FAILED).
const CK_END_REASON_FAILED = 1;
// CXCallEndedReason.remoteEnded — a group ring a newer invitation replaced.
const CK_END_REASON_REMOTE_ENDED = 2;
// CXCallEndedReason.unanswered — a ring that was over before it was shown: a missed call,
// as the AppDelegate ends a stale ring natively.
const CK_END_REASON_UNANSWERED = 3;
// CXCallEndedReason.declinedElsewhere — a ring this account already declined.
const CK_END_REASON_DECLINED_ELSEWHERE = 5;

/** What the VoIP path asks of the call manager: its judgement of a ring, then the seat. */
type CallManagerLike = Pick<CallManager, "judgeInvite" | "processIncomingInvite">;

// =============================================================================
// CallKeep Service (iOS)
// =============================================================================

/**
 * Whether a CallKit UUID names no call by itself: a group ring's (`meshRingUuid`) and a locked
 * ring's (`RingSeal.lockedCallUUID`) are derived, version 8; a 1:1 call's UUID is its call id,
 * version 4. Only the report of the ring says which call and which ring such a UUID is.
 */
function isDerivedRingUuid(callUUID: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
    callUUID.toLowerCase(),
  );
}

/**
 * What CallKit is told a ring ended by: another device of this account answered (the own seal),
 * or the other side ended it (the caller's seal is one for a cancel and for "taken").
 */
function ringEndReason(own: boolean): CallEndReason {
  return (own ? "ANSWERED_ELSEWHERE" : "REMOTE_HANGUP") as CallEndReason;
}

/** The payload the AppDelegate reported a ring push to CallKit with (its `ringState`). */
function isNativeRingPayload(payload: unknown): payload is Record<string, unknown> {
  if (typeof payload !== "object" || payload === null) return false;
  const state = (payload as Record<string, unknown>).ringState;
  return state === "opened" || state === "unopened_locked";
}

/** The CallKit calls named by RNCallKeep's queue of this launch's events (reports and actions). */
async function callsOfThisLaunch(): Promise<Set<string>> {
  const events = (await RNCallKeep.getInitialEvents()) as unknown as Array<{
    data?: { callUUID?: unknown };
  }>;
  const uuids = new Set<string>();
  for (const event of events ?? []) {
    const uuid = event?.data?.callUUID;
    if (typeof uuid === "string" && uuid !== "") uuids.add(uuid.toLowerCase());
  }
  return uuids;
}

class CallKeepService extends EventEmitter implements ICallKeepService {
  private static instance: CallKeepService | null = null;
  private isInitialized: boolean = false;
  private voipToken: string | null = null;
  private activeCalls: Map<string, ActiveCall> = new Map();
  // Cold-start answer stash: a CallKit answer that arrived (live or replayed
  // via RNCallKeep didLoadWithEvents) BEFORE the VoIP-push replay seated the
  // call in JS. Completed by handleVoIPNotification the moment the call seats.
  private pendingAnswerCallUUID: string | null = null;
  // The app's own mute actions coming back from CallKit, told apart from the person's taps.
  private readonly muteEcho = new CallKitMuteEcho();
  // Calls the user DECLINED on CallKit, and which ring (a group call
  // keeps its id across re-invitations: declinedRings.ts). CallKit has ended
  // them: a VoIP push for one of them — the replay at boot, which runs after the
  // replayed End, or a duplicate delivery — must not display or seat it again.
  // PushKit requires every push to be reported to CallKit, so such a push is
  // ended there at once. Bounded; oldest out.
  private readonly declined = new DeclinedRings(DECLINED_IDS_MAX);
  // Every ring CallKit was given, by its UUID: from the push (here, or the
  // AppDelegate's report as CallKit answered it, payload and all) and from
  // presentIncomingCall. Forgotten when JS ends the ring itself, so its own End
  // is never read as the user's. Bounded; oldest out.
  private readonly rings = new Map<string, RingRecord>();
  /**
   * Ring ends that came before their ring, by RING (`ringMemoryKey`: a 1:1 call's
   * id, a group ring's call id and invitation): the caller the end's seal named
   * (null: this account's own word), and when. That ring from that caller, seen inside the window,
   * is ended the moment CallKit reports it; a later invitation of the same group call is another
   * ring and rings.
   */
  private readonly endedBeforeRing = new Map<string, { callerUserId: string | null; at: number }>();
  /**
   * Declines replayed at a cold start for a ring whose report has not reached JS, under a UUID
   * that names no call (a group ring's, a locked ring's): by UUID, when. The decline goes when the
   * report (or the push) names the ring, inside `ENDED_BEFORE_RING_MS`.
   */
  private readonly declinedUnreported = new Map<string, number>();
  private appState: AppStateStatus = "active";

  private constructor() {
    super();
  }

  static getInstance(): CallKeepService {
    if (!CallKeepService.instance) {
      CallKeepService.instance = new CallKeepService();
    }
    return CallKeepService.instance;
  }

  // ===========================================================================
  // Initialization
  // ===========================================================================

  /**
   * Initialize CallKeep and VoIP Push
   */
  async initialize(config: CallKeepConfig): Promise<string | null> {
    if (Platform.OS !== "ios") {
      console.log("[CallKeepService] Only available on iOS");
      return null;
    }

    if (this.isInitialized) {
      return this.voipToken;
    }

    try {
      // Setup CallKeep
      await this.setupCallKeep(config);

      // Sweep ghost native calls BEFORE anything can start a new one.
      await this.sweepStaleNativeCalls();

      // Setup VoIP Push
      await this.setupVoIPPush();

      // Track app state
      this.setupAppStateListener();

      this.isInitialized = true;
      console.log("[CallKeepService] Initialized successfully");

      return this.voipToken;
    } catch (error) {
      console.error("[CallKeepService] Initialization failed:", error);
      throw error;
    }
  }

  /**
   * End ghost native CallKit calls left over from a previous JS lifetime.
   *
   * The CXCallController's call list lives in the NATIVE process and survives
   * JS reloads (metro dev reload mid-call), JS crashes, and failed call
   * setups whose teardown never reached RNCallKeep. A ghost is invisible to
   * this fresh JS instance but very visible to iOS: the next outgoing
   * startCall becomes a SECOND call on top of it, and iOS presents its
   * system call surface for multi-call (the redundant "CallKit banner over
   * our in-app UI" report; Apple forum 764532 documents the
   * second-call surface). A native call app never hits this because its native
   * state can't outlive its call UI the way a dev-reloaded RN app's can.
   *
   * Safety: this runs at initialize, when this JS instance owns NO calls yet.
   * Any native call that is OUTGOING or already CONNECTED cannot be
   * legitimate (only JS drives those lifecycles, and JS just booted) — end
   * it. An UNANSWERED INCOMING call (outgoing=false, hasConnected=false) is
   * left alone: a cold-start VoIP push legitimately displays CallKit before
   * this code runs, and the pendingAnswer/didLoadWithEvents path owns it.
   */
  private async sweepStaleNativeCalls(): Promise<void> {
    try {
      const calls = await RNCallKeep.getCalls();
      if (!calls || calls.length === 0) return;
      // A call CallKit was given or acted on in THIS launch is no ghost:
      // the AppDelegate reports a cold start's ring before JS runs, the user may answer it
      // before JS runs too, and those events wait in RNCallKeep's queue, replayed to JS while
      // this sweep runs. Named by that queue, never by timing.
      const thisLaunch = await callsOfThisLaunch();
      for (const call of calls) {
        if (call.hasEnded) continue;
        if (thisLaunch.has(call.callUUID.toLowerCase())) {
          console.log(
            "[CallKeepService] Stale-call sweep: leaving a call of this launch alone:",
            callTag(call.callUUID),
          );
          continue;
        }
        // The call we're mid-answering from a COLD START (lock-screen /
        // background answer) is incoming AND connected=true — CallKit flips it
        // to connected the instant the user taps Answer, BEFORE our JS seats
        // it. That makes it look exactly like a "ghost connected incoming"
        // below. The didLoadWithEvents replay has already stashed its UUID in
        // pendingAnswerCallUUID (RNCallKeep replays cached events synchronously
        // during setup, before this sweep runs), so skip it — ending it here
        // killed the call the user just answered.
        if (
          this.pendingAnswerCallUUID &&
          call.callUUID.toLowerCase() === this.pendingAnswerCallUUID
        ) {
          console.log(
            "[CallKeepService] Stale-call sweep: leaving just-answered cold-start call alone:",
            callTag(call.callUUID),
          );
          continue;
        }
        const isUnansweredIncoming = !call.outgoing && !call.hasConnected;
        if (isUnansweredIncoming) {
          console.log(
            "[CallKeepService] Stale-call sweep: leaving unanswered incoming call alone:",
            callTag(call.callUUID),
          );
          continue;
        }
        // An ANSWERED incoming call JS does not know yet is not judged now:
        // a cold start from a ring answered on the lock screen looks the same, and the events
        // that would name it (the AppDelegate's report, the Answer) can reach JS after this
        // sweep or not at all. It is judged at the end of its ring's lifetime: still seated by
        // no path then, it is a ghost.
        if (!call.outgoing) {
          console.log(
            "[CallKeepService] Stale-call sweep: an answered incoming call JS does not know yet, judged at the ring's end:",
            callTag(call.callUUID),
          );
          // CallKit says it is connected: the user answered it. That is the Answer, whether or
          // not its event reached JS; whichever path seats the call drives it.
          this.pendingAnswerCallUUID = call.callUUID.toLowerCase();
          const seated = this.getCallByUUID(call.callUUID);
          if (seated) this.completeStashedAnswer(seated.callUUID, seated.callId);
          this.judgeUnknownIncomingLater(call.callUUID);
          continue;
        }
        console.warn(
          `[CallKeepService] Stale-call sweep: ending ghost native call ${callTag(call.callUUID)} ` +
            `(outgoing=${call.outgoing} connected=${call.hasConnected}) — survived a previous JS lifetime`,
        );
        RNCallKeep.reportEndCallWithUUID(call.callUUID, CK_END_REASON_FAILED);
      }
    } catch (error) {
      // Diagnostic sweep must never block initialization — but surface it.
      console.error("[CallKeepService] Stale-call sweep failed:", error);
    }
  }

  /**
   * An incoming CallKit call no path has seated, judged when its ring could no longer be
   * current (`STALE_INVITE_MS`, the window an invite is still taken in): seated by then, it is
   * the call; not, it ended the life that rang it, and goes.
   */
  private judgeUnknownIncomingLater(callUUID: string): void {
    setTimeout(() => {
      if (this.getCallByUUID(callUUID)) return;
      void RNCallKeep.getCalls().then(calls => {
        const still = (calls ?? []).find(
          c => c.callUUID.toLowerCase() === callUUID.toLowerCase() && !c.hasEnded,
        );
        if (!still || this.getCallByUUID(callUUID)) return;
        console.warn(
          `[CallKeepService] Stale-call sweep: ending incoming call ${callTag(callUUID)} no path seated within its ring's lifetime`,
        );
        RNCallKeep.reportEndCallWithUUID(callUUID, CK_END_REASON_FAILED);
      });
    }, STALE_INVITE_MS);
  }

  /**
   * Setup CallKeep (CallKit)
   */
  private async setupCallKeep(config: CallKeepConfig): Promise<void> {
    await RNCallKeep.setup(this.callKeepOptions(config) as any);
    // "Show in notifications" decides whether calls go to Recents: a change re-stores the
    // provider's settings, which the patched react-native-callkeep applies before its next report
    // (`refreshProviderConfiguration`, the native PushKit report included).
    onShownSettingChanged(() => {
      RNCallKeep.setSettings(this.callKeepOptions(config) as any);
      logger.info("callkit.settings_restored", {});
    });

    // Register event handlers
    this.registerCallKeepEvents();

    console.log("[CallKeepService] CallKeep setup complete");
  }

  /**
   * The provider's options. Recents only when the app asks for it AND the setting lets a call be
   * named (`callKitRecents`): under "Nothing" the Phone app keeps no AnChat call.
   */
  private callKeepOptions(config: CallKeepConfig) {
    return {
      ios: {
        appName: config.appName,
        imageName: config.imageName,
        ringtoneSound: config.ringtoneSound,
        includesCallsInRecents: callKitRecents(config.includesCallsInRecents ?? false),
        supportsVideo: config.supportsVideo ?? true,
        // CXProviderConfiguration.supportedHandleTypes. AnChat calls are keyed
        // on internal user identifiers, NEVER phone numbers — so the handle is
        // "generic" (matches AppDelegate's reportNewIncomingCall handleType).
        // WHY THIS MATTERS: react-native-callkeep defaults supportedHandleTypes
        // to CXHandleTypePhoneNumber when `handleType` is omitted, which makes
        // iOS associate AnChat with phone-number contacts and list it as a
        // "call with" option on every Contacts card outside the app — wrong for
        // an identity-based messenger. "generic" removes AnChat from that menu.
        handleType: "generic",
        maximumCallGroups: String(config.maximumCallGroups ?? 2),
        maximumCallsPerCallGroup: String(config.maximumCallsPerCallGroup ?? 1),
      },
      android: {
        alertTitle: "Permissions required",
        alertDescription: "This app needs access to make and manage calls",
        cancelButton: "Cancel",
        okButton: "OK",
      },
    };
  }

  /**
   * Setup VoIP Push Notifications
   */
  private setupVoIPPush(): Promise<void> {
    return new Promise(resolve => {
      // Register for VoIP push
      VoipPushNotification.registerVoipToken();

      // Dedup the `voipToken` emit — the same PushKit token can arrive
      // multiple times in quick succession during boot:
      //   1× live "register" event when iOS hands credentials
      //   N× cached events via "didLoadWithEvents" if AppDelegate did
      //   early PushKit registration (each cached event for the SAME
      //   token re-fires when JS bridge attaches)
      // Subscribers (useOramaPushRegistration) used to receive 3+ emits
      // and fire 3+ parallel registration POSTs before the fingerprint
      // dedup could block them. Emitting once per unique token here
      // makes the contract correct at the source.
      const emitTokenIfNew = (token: string, source: string) => {
        if (!token) return;
        if (this.voipToken === token) {
          console.log(`[CallKeepService] VoIP token duplicate suppressed (source=${source})`);
          return;
        }
        console.log(`[CallKeepService] VoIP token received (source=${source})`);
        this.voipToken = token;
        this.emit("voipToken", { token });
      };

      // Handle token registration (live event from PushKit).
      VoipPushNotification.addEventListener("register", (token: string) => {
        emitTokenIfNew(token, "register");
      });

      // Handle incoming VoIP push notification.
      VoipPushNotification.addEventListener("notification", (notification: any) => {
        void this.handleVoIPNotification(notification);
      });

      // Handle cached events from native side. Fires when JS bridge starts
      // up and there are events that were emitted before any JS listener
      // was attached — common when AppDelegate performs early PushKit
      // registration in didFinishLaunchingWithOptions: PushKit credentials
      // arrive within milliseconds, but the JS bridge isn't up for several
      // seconds, so the `register` event never reaches a JS listener.
      // Instead RNVPN replays them here via didLoadWithEvents.
      VoipPushNotification.addEventListener("didLoadWithEvents", (events: any[]) => {
        console.log(
          "[CallKeepService] didLoadWithEvents fired with",
          events?.length ?? 0,
          "cached event(s)",
        );
        if (!events || events.length === 0) return;
        events.forEach(event => {
          if (event.name === "RNVoipPushRemoteNotificationsRegisteredEvent") {
            emitTokenIfNew(event.data, "cached/didLoadWithEvents");
          } else if (event.name === "RNVoipPushRemoteNotificationReceivedEvent") {
            void this.handleVoIPNotification(event.data);
          }
        });
      });

      resolve();
    });
  }

  /**
   * Register CallKeep event handlers
   */
  private registerCallKeepEvents(): void {
    // Call answered from CallKit UI
    RNCallKeep.addEventListener("answerCall", ({ callUUID }) => {
      this.handleAnswerAction(callUUID);
    });

    // Cold-start replay: CallKit ACTIONS (answer/end) performed while the JS
    // bridge was still booting (app launched FROM the VoIP push of a killed
    // app) are cached natively and replayed here once JS attaches. This is
    // RNCallKeep's didLoadWithEvents — DISTINCT from RNVoipPushNotification's
    // (handled in setupVoIPPushNotifications), which replays the PUSH payload
    // (seats the call). Without this listener, an answer tapped during boot
    // was silently lost: the callee sat RINGING forever while the caller rang
    // out to NO_ANSWER.
    RNCallKeep.addEventListener("didLoadWithEvents", (events: any[]) => {
      console.log(
        "[CallKeepService] RNCallKeep didLoadWithEvents fired with",
        events?.length ?? 0,
        "cached action(s)",
      );
      if (!events || events.length === 0) return;
      // In order, each to its end: the report of a ring seats it (the opened
      // payload, `seatReportedRing`), and an Answer replayed after it must find
      // the call seated, not race it.
      void (async () => {
        for (const event of events) {
          const uuid = event?.data?.callUUID;
          if (!uuid) continue;
          if (event.name === "RNCallKeepPerformAnswerCallAction") {
            this.handleAnswerAction(uuid);
          } else if (event.name === "RNCallKeepPerformEndCallAction") {
            this.handleEndAction(uuid, "replay");
          } else if (event.name === "RNCallKeepDidDisplayIncomingCall") {
            await this.noteCallKitReport(event.data);
          }
        }
      })();
    });

    // What CallKit answered to each incoming call reported to it — by the
    // AppDelegate for a VoIP push (`fromPushKit`), or by displayIncomingCall.
    // A refusal is the one fact about a ring the user never sees: CallKit shows
    // nothing and says why only here (a group call rung
    // again after the user declined it on the lock screen showed nothing, the
    // app rang 30 s behind a blank screen, and no log could say why).
    RNCallKeep.addEventListener("didDisplayIncomingCall", event => {
      void this.noteCallKitReport(event);
    });

    // Call ended from CallKit UI
    RNCallKeep.addEventListener("endCall", ({ callUUID }) => {
      console.log("[CallKeepService] Call ended:", callTag(callUUID));
      this.handleEndAction(callUUID, "live");
    });

    // Mute set from the CallKit UI. One the app asked for itself (the app's own mute, shown on
    // CallKit) comes back here too, with its twin (callKitMuteEcho): both are already the
    // call's state and are not passed on, so a late one never undoes a newer change.
    RNCallKeep.addEventListener("didPerformSetMutedCallAction", ({ callUUID, muted, fromApp }) => {
      const call = this.getCallByUUID(callUUID);
      const source = this.muteEcho.sourceOf(callUUID, muted, Boolean(fromApp));
      logger.info("call.callkit_mute", { muted, known: Boolean(call), source });
      if (call && source === "person") {
        this.emit("callMuted", { callId: call.callId, muted });
      }
    });

    // Hold toggled from CallKit UI
    RNCallKeep.addEventListener("didToggleHoldCallAction", ({ callUUID, hold }) => {
      const call = this.getCallByUUID(callUUID);
      if (call) {
        this.emit("callHeld", { callId: call.callId, onHold: hold });
      }
    });

    // DTMF input from CallKit UI
    RNCallKeep.addEventListener("didPerformDTMFAction", ({ callUUID, digits }) => {
      const call = this.getCallByUUID(callUUID);
      if (call) {
        this.emit("dtmf", { callId: call.callId, digits });
      }
    });

    // CallKit's didActivate/didDeactivateAudioSession are deliberately NOT listened
    // to. The AnchatCallAudio module (the one owner of the call audio session) takes the session natively, from notifications the callkeep patch
    // posts at CallKit's own callbacks: a JS listener would miss the activation of a
    // call answered from the lock screen after a cold start from a VoIP push (the
    // event fires before JS runs and is not replayed).

    // Provider reset (system killed our calls)
    RNCallKeep.addEventListener("didResetProvider", () => {
      console.log("[CallKeepService] Provider reset - clearing all calls");
      this.activeCalls.clear();
      this.rings.clear();
    });
  }

  /**
   * Setup app state listener
   */
  private setupAppStateListener(): void {
    AppState.addEventListener("change", nextAppState => {
      this.appState = nextAppState;
    });
  }

  // ===========================================================================
  // VoIP Push Handling
  // ===========================================================================

  /**
   * Say what CallKit answered to an incoming call report. The JS
   * displayIncomingCall of a call the AppDelegate already reported is refused
   * `CallUUIDAlreadyExists` by design (the dedupe); `fromPushKit` tells the two
   * reports apart.
   */
  private async noteCallKitReport(event: {
    callUUID?: string;
    error?: string;
    errorCode?: string;
    fromPushKit?: string;
    payload?: unknown;
  }): Promise<void> {
    let seated: Promise<void> | null = null;
    if (event.callUUID && event.fromPushKit === "1") {
      const payload = event.payload;
      if (isNativeRingPayload(payload)) seated = this.seatReportedRing(payload);
      else seated = this.noteReportedPush(event.callUUID, payload);
    }
    const known = event.callUUID ? this.rings.get(event.callUUID.toLowerCase()) : undefined;
    const fields = {
      callUUID: event.callUUID ?? null,
      fromPushKit: event.fromPushKit === "1",
      // Which call and which ring of it the UUID is: a group ring's
      // UUID is not its call id, and the log must still say what was refused.
      callId: known?.callId ?? null,
      ringId: known ? ringIdOf(known.ring) : null,
    };
    if (event.errorCode) {
      logger.warn("call.callkit_report_refused", {
        ...fields,
        errorCode: event.errorCode,
        error: event.error ?? null,
      });
    } else {
      logger.info("call.callkit_reported", fields);
    }
    if (seated) await seated;
  }

  /**
   * A ring the AppDelegate reported to CallKit: the payload it reported it with is
   * the seal opened natively, in the contract's names (`ringState` "opened"), or a ring the
   * phone could not open before its first unlock (`ringState` "unopened_locked"). This is
   * where a ring push is seated: the push PushKit hands JS raw carries only the seal.
   */
  private seatReportedRing(payload: Record<string, unknown>): Promise<void> {
    return this.seatRing(payload, true);
  }

  /**
   * Handle incoming VoIP push notification
   */
  private async handleVoIPNotification(notification: any): Promise<void> {
    const raw = notification?.getData?.() || notification?.data || notification;
    // A sealed ring (`type` "ring" + `r`): the AppDelegate opened it and reported it to
    // CallKit with the opened fields, and that report seats it (`seatReportedRing`). The raw
    // push names nothing JS can seat without opening the seal again.
    if (raw?.type === "ring" && raw?.ringState === undefined) {
      logger.info("call.voip_ring_left_to_report", {});
      return;
    }
    return this.seatRing(raw, false);
  }

  /**
   * Seat a ring: `reportedNatively` when the AppDelegate already reported it to CallKit (its
   * opened payload), so JS reports nothing again.
   */
  private async seatRing(notification: any, reportedNatively: boolean): Promise<void> {
    console.log("[CallKeepService] VoIP notification received:", notification?.type ?? "unknown");

    try {
      // Cancel push — the ring leg's counterpart (call-push-handler publishes
      // type="call.ended" when the caller hangs up / the call dies). A callee
      // rung purely by the VoIP push holds no session from the invite, so the
      // caller's end frame on its call-signal inbox can't open — this push is
      // what stops the native CallKit ring. reportCallEnded is idempotent and
      // a no-op when no call with that id is ringing.
      const rawData = notification.getData?.() || notification.data || notification;

      // Cross-account guard (multi-account / stale registration). A VoIP call
      // push can reach this PHYSICAL device for an account that is NOT the one
      // currently signed in — e.g. the device still carries another account's
      // push registration, so that account's call.invite (or its call.ended
      // cancel) is delivered here and we'd ring/dismiss a call that isn't ours
      // (the caller "ringing itself", a stray voice ring from a video call's
      // cancel push, etc). iOS forced AppDelegate to reportNewIncomingCall for
      // EVERY push, so we can't drop it silently — we dismiss that CallKit
      // report and bail. The account is THIS phone's mapping of the ring's tag
      // (`ringAccount.ts`): no wake names one, and a wake's
      // `recipientUserId` is never read. A tag that maps nowhere, or a table that
      // cannot be read, is said by name and never taken for another account:
      // the ring is not suppressed on that basis.
      const activeUserId = authStore.getState().userId;
      const ringAccount = await ringAccountOf(rawData, { accountForTag: accountForWakeTag });
      if (ringAccount.kind === "tag_unknown" || ringAccount.kind === "tag_store_unreadable") {
        logger.warn("call.ring_account_unread", { why: ringAccount.kind });
      }
      const pushRecipientId = ringAccountId(ringAccount) ?? undefined;
      if (pushRecipientId && activeUserId && pushRecipientId !== activeUserId) {
        console.warn(
          `[CallKeepService] Cross-account VoIP push ignored (recipient=${pushRecipientId} active=${activeUserId} type=${rawData?.type} callId=${typeof rawData?.callId === "string" ? callTag(rawData.callId) : "none"})`,
        );
        if (typeof rawData?.callId === "string") {
          // Clear the incoming-call UI AppDelegate was forced to present for a
          // call that does not belong to the active account — under the UUID it
          // presented it with (a group ring's own).
          RNCallKeep.reportEndCallWithUUID(
            reportedUuidOfPush(rawData, rawData.callId),
            CK_END_REASON_FAILED,
          );
        }
        return;
      }

      // A ring the phone could not open before its first unlock: reported as
      // "Incoming call" under its locked UUID. Nothing is seated until the app, after the
      // unlock, pulls the mailbox and opens the `call.ring` whose `r_hash` names it
      // (`adoptLockedRing`). The ring's end cannot be matched before that: the call ends at its
      // ring timeout, or when the ring opens.
      if (rawData?.ringState === "unopened_locked" && typeof rawData?.r === "string") {
        const lockedUUID = String(rawData.callId ?? "");
        const rHash = ringHash(ringFromWire(rawData.r));
        if (lockedUUID !== "" && !this.activeCalls.has(lockedUUID)) {
          this.activeCalls.set(lockedUUID, {
            callUUID: lockedUUID,
            callId: lockedUUID,
            callerName: "",
            hasVideo: false,
            isOutgoing: false,
            answered: false,
            ring: DIRECT_RING,
            recipientUserId: pushRecipientId,
            lockedRHash: rHash,
          });
        }
        logger.info("call.ring_locked_reported", {});
        // Declined before this report reached JS: declined as the entry just made.
        if (lockedUUID !== "" && this.takeDeclinedUnreported(lockedUUID)) {
          this.handleEndAction(lockedUUID, "replay");
        }
        return;
      }

      // Parse the notification payload
      const payload = this.parseNotificationPayload(notification);
      const ring = ringOfPush(rawData);

      // The CallKit UUID the AppDelegate reported this push under: a 1:1 call's
      // id (one identity across native, JS and CallKit; a call id is an
      // RFC 4122 v4 UUID, valid for NSUUID), or a group ring's own.
      const callUUID = callKitUuidOf(payload.callId, ring);

      // The user declined this ring on CallKit (the End replay at boot runs
      // before this push is read; a duplicate delivery after it). CallKit ended
      // it, but this push made AppDelegate report it to CallKit once more, as
      // PushKit requires: end that report, and ring for nothing. A later
      // invitation into the same group call is another UUID, and rings.
      if (this.declined.swallows(callUUID)) {
        logger.info("call.voip_push_for_declined_call", {
          callId: payload.callId,
          ...ringFields(ring),
        });
        RNCallKeep.reportEndCallWithUUID(callUUID, CK_END_REASON_FAILED);
        // Its End came before this report reached JS: the report names the ring, and its
        // decline goes now.
        if (this.takeDeclinedUnreported(callUUID)) {
          void this.declineIncoming(callUUID, payload.callId, pushRecipientId ?? null, ring);
        }
        return;
      }

      // Resolved BEFORE the dedup check: from that check to `activeCalls.set` below nothing may
      // wait, or two copies of one ring (PushKit's delivery and the replay) both pass the check
      // and both seat. MUTATION: resolved after the check — one ring seats twice.
      const manager = await this.seatedManager();

      // Dedup: a foreground WS-signaling invite (presentIncomingCall) or a prior
      // VoIP-push report for the same ring may have already displayed it.
      // Re-displaying would create a second CallKit UI + activeCalls entry.
      const alreadyPresented = this.getCallByUUID(callUUID);
      if (alreadyPresented) {
        alreadyPresented.recipientUserId ??= pushRecipientId;
        this.emit("incomingCall", payload);
        return;
      }

      // Judged BEFORE anything is shown: a ring that was over before it
      // reached JS — the replay at sign-in or a foreground catch-up of a ring that ended while
      // the account was signed out, cancelled, declined here, or past the ring window — flashed
      // on CallKit and was ended a moment later, because CallKit was given it first and the
      // manager's guard dropped it after. JS never shows a dead ring; a ring the AppDelegate
      // already reported (PushKit makes it report every push at once) is ended here, at once,
      // under the UUID it was reported with, before anything waits on the manager.
      const endedFirst = this.takeEndedBeforeRing(
        payload.callId,
        ringIdOf(ring) ?? "",
        payload.callerId,
      );
      const dead = endedFirst ? "ended_first" : this.verdictOf(manager, payload);
      if (dead !== null) {
        logger.info("call.voip_ring_dead_on_arrival", {
          callId: payload.callId,
          reason: dead,
          reportedNatively,
          ...ringFields(ring),
        });
        if (endedFirst) logger.info("call.ring_ended_before_it_rang", {});
        if (reportedNatively) {
          RNCallKeep.reportEndCallWithUUID(
            callUUID,
            dead === "declined_here"
              ? CK_END_REASON_DECLINED_ELSEWHERE
              : dead === "ended_first"
                ? CK_END_REASON_REMOTE_ENDED
                : CK_END_REASON_UNANSWERED,
          );
        }
        // Still the manager's to settle: its guard records the MISSED row and its late notice
        // (one rule for every path). A ring whose end came first is not: nothing was seated for
        // that end to end, so its row comes via the mailbox, whose pull judges the ring as one
        // that was over before it was seen here.
        if (!endedFirst && manager) {
          await manager.processIncomingInvite(payload).catch((err: unknown) =>
            logger.warn("call.voip_dead_ring_unsettled", {
              error: err instanceof Error ? err.name : "unknown",
            }),
          );
        }
        return;
      }
      this.supersedeOlderRing(payload.callId, callUUID);

      const shown = callKitIdentity(
        "callkit_voip_display",
        payload.callId,
        payload.callerName ?? "Unknown",
        payload.callId,
      );
      const callerName = shown.name;

      if (!reportedNatively) {
        RNCallKeep.displayIncomingCall(
          callUUID,
          shown.handle,
          callerName,
          "generic",
          payload.callType === "VIDEO" || payload.callType === "GROUP_VIDEO",
        );
      }

      // Store active call
      this.activeCalls.set(callUUID, {
        callUUID,
        callId: payload.callId,
        callerName,
        hasVideo: payload.callType === "VIDEO" || payload.callType === "GROUP_VIDEO",
        isOutgoing: false,
        answered: false,
        ring,
        recipientUserId: pushRecipientId,
        callerUserId: payload.callerId,
      });
      this.rememberRing({
        callUUID,
        callId: payload.callId,
        ring,
        recipientUserId: pushRecipientId ?? null,
        callerUserId: payload.callerId,
      });

      // Construct Call domain object via CallManager — single converged
      // entry point for all incoming-call sources (WS signaling, VoIP push,
      // cold-start). Replaces the legacy duplicate `setIncomingCall` path.
      // CallManager may not be initialized yet if VoIP push arrives during
      // app boot — in that case we still display via native CallKit (above)
      // and the WS signaling path will catch up when bootstrap completes.
      try {
        if (!manager) throw new Error("CallManager not initialized");
        await manager.processIncomingInvite(payload);
      } catch (err) {
        console.warn(
          "[CallKeepService] CallManager not ready yet; native CallKit UI is displayed, JS Call will be constructed when WS signaling delivers the invite:",
          err,
        );
      }

      // Emit event for any JS listeners that watch CallKeepService directly.
      this.emit("incomingCall", payload);

      // Complete a stashed cold-start answer: the user tapped Answer while the
      // JS bridge was still booting; the action was stashed by
      // handleAnswerAction and the call is seated NOW — drive the accept.
      this.completeStashedAnswer(callUUID, payload.callId);
    } catch (error) {
      console.error("[CallKeepService] Failed to handle VoIP notification:", error);
    }
  }

  /** The call manager seated for this account, or null while none is (a cold start's boot). */
  private async seatedManager(): Promise<CallManagerLike | null> {
    const { peekCallManager } = await import("../managers/CallManager");
    return peekCallManager();
  }

  /**
   * Why a ring must not be shown, or null: the manager's own judgement when one is seated; with
   * none yet, the ring's age alone (the one guard that needs no memory of this account's calls).
   * MUTATION: always null — "a ring that was over before it reached JS is never shown" fails.
   */
  private verdictOf(
    manager: CallManagerLike | null,
    payload: CallInvitePayload,
  ): "declined_here" | "cancelled" | "stale" | null {
    if (manager) return manager.judgeInvite(payload);
    return isStaleInviteAt(payload.timestamp, Date.now()) ? "stale" : null;
  }

  /**
   * The `call.invite` wake, read by the contract's own names. It names no `callType` and no `callerName`:
   * video is `hasVideo`, the kind of call is `callKind`, and CallKit was
   * already given the caller's name natively (AppDelegate's PushKit delegate, by
   * `callerUserId`). A wake that breaks the contract throws, naming the key: by
   * now CallKit is ringing, and a quiet null would leave it ringing for nothing.
   */
  private parseNotificationPayload(notification: any): CallInvitePayload {
    const data = notification.getData?.() || notification.data || notification;
    const text = (key: string): string => {
      const value = data[key];
      if (typeof value !== "string" || value === "") {
        throw new Error(`call.invite wake: ${key} is not a non-empty string`);
      }
      return value;
    };
    if (typeof data.hasVideo !== "boolean") {
      throw new Error("call.invite wake: hasVideo is not a boolean");
    }
    // `timestamp` feeds CallManager.isStaleInvite, the backstop that stops a
    // late ring (an APNs retry) for a dead call: a stand-in would disable it.
    if (typeof data.timestamp !== "number" || !Number.isFinite(data.timestamp)) {
      throw new Error("call.invite wake: timestamp is not a number");
    }
    // The kind of call: a 1:1 ring says "p2p", a group call's ring
    // "mesh". The wake names no conversation type any more — that
    // was the shape a DM had on the server — and nothing else rings by PushKit
    // (a Space never does), so any other kind is a wake built wrong.
    if (data.callKind !== "p2p" && data.callKind !== "mesh") {
      throw new Error(`call.invite wake: callKind ${String(data.callKind)} is not p2p or mesh`);
    }
    const mesh = data.callKind === "mesh";
    return {
      // Its invitation names the ring: its CallKit UUID and its decline.
      ...(mesh ? { callKind: "mesh" as const, ringId: text("startedAt") } : {}),
      callId: text("callId"),
      // A ring names no conversation (the call's seal names the caller, and the
      // conversation is the contact's): the ring the app opens from the mailbox fills it in.
      conversationId: typeof data.conversationId === "string" ? data.conversationId : "",
      // The wake names the caller by `callerUserId`; the CallInvitePayload field is `callerId`.
      callerId: text("callerUserId"),
      callType: data.hasVideo ? CallType.VIDEO : CallType.AUDIO,
      isGroupCall: false,
      timestamp: data.timestamp,
    };
  }

  // ===========================================================================
  // Outgoing Calls
  // ===========================================================================

  /**
   * Start an outgoing call.
   *
   * RNCallKeep.startCall signature:
   *   startCall(uuid, handle, contactIdentifier, handleType, hasVideo)
   *
   * The `handle` is what iOS surfaces in the Phone app's call-detail row
   * as "Social profile" / contact handle. AnChat doesn't have phone
   * numbers / emails / real iOS contacts, so we pass the callee's display
   * name as BOTH handle and contactIdentifier — iOS shows the name in
   * both slots, and the row collapses cleanly instead of leaking a UUID.
   * Previously we passed the call's own UUID as handle by mistake, which
   * surfaced "Social profile <uuid>" in iOS Recents.
   */
  startCall(callId: string, calleeName: string, hasVideo: boolean = false): string | null {
    // Dedup: a single outgoing call must map to one CallKit UUID even if the
    // audio controller's ensureSession is reached more than once.
    const existing = this.getCallByCallId(callId);
    if (existing) {
      return existing.callUUID;
    }
    // A group call's id (32 hex) is no CallKit UUID, and CallKit given one throws
    // natively. Every group call has a CallKit call of its own before it gets here:
    // its ring's (presentIncomingCall, the VoIP push), or the 1:1 call it grew from
    // (whose id the call's native id is). One reaching here has neither, and no
    // CallKit call is made up for it.
    if (!CALLKIT_UUID.test(callId)) {
      logger.warn("call.callkit_start_refused", { callId, why: "not_a_callkit_uuid" });
      return null;
    }

    // callId is the canonical CallKit UUID (see handleVoIPNotification / AppDelegate).
    const callUUID = callId;
    const shown = callKitIdentity("callkit_start", callId, calleeName, calleeName || "Unknown");

    RNCallKeep.startCall(callUUID, shown.handle, shown.name, "generic", hasVideo);

    this.activeCalls.set(callUUID, {
      callUUID,
      callId,
      callerName: shown.name,
      hasVideo,
      isOutgoing: true,
      answered: false,
      ring: DIRECT_RING,
    });

    console.log("[CallKeepService] Started outgoing call:", callTag(callId));
    return callUUID;
  }

  /**
   * Present an incoming call through CallKit for the FOREGROUND signaling path
   * (the VoIP-push path displays via handleVoIPNotification). Dedups by callId so
   * a call already displayed by a VoIP-push wake isn't reported twice. This makes
   * CallKit the sole iOS audio-session owner for every call direction + app state.
   */
  presentIncomingCall(payload: {
    callId: string;
    callerName?: string;
    isVideo: boolean;
    ringId?: string | null;
  }): string {
    // The UUID the native VoIP-push path reports the same ring under: a 1:1
    // call's id, a group ring's own.
    const ring: NativeRing = payload.ringId
      ? { kind: "mesh", ringId: payload.ringId }
      : DIRECT_RING;
    const callUUID = callKitUuidOf(payload.callId, ring);
    const existing = this.getCallByUUID(callUUID);
    if (existing) {
      return existing.callUUID;
    }
    this.supersedeOlderRing(payload.callId, callUUID);
    const shown = callKitIdentity(
      "callkit_present",
      payload.callId,
      payload.callerName || "Unknown",
      payload.callId,
    );
    const callerName = shown.name;

    RNCallKeep.displayIncomingCall(callUUID, shown.handle, callerName, "generic", payload.isVideo);

    this.activeCalls.set(callUUID, {
      callUUID,
      callId: payload.callId,
      callerName,
      hasVideo: payload.isVideo,
      isOutgoing: false,
      answered: false,
      ring,
    });
    this.rememberRing({ callUUID, callId: payload.callId, ring, recipientUserId: null });

    logger.info("CallKeep presented incoming call (foreground signaling)", {
      callId: payload.callId,
    });
    // The ring CallKit showed from the push may be seated by THIS path, the call's own
    // frames, before (or instead of) the push's report reaching JS (the Answer waited stashed, the call rang on, and its end was taken for a decline).
    // Called as the call becomes RINGING; the answer goes once that change is done.
    void Promise.resolve().then(() => this.completeStashedAnswer(callUUID, payload.callId));
    return callUUID;
  }

  /**
   * An Answer tapped before JS seated the call (a cold start, `handleAnswerAction`'s stash)
   * is driven now that a path seated it: whichever path seats it, the answer is not lost.
   */
  private completeStashedAnswer(callUUID: string, callId: string): void {
    if (this.pendingAnswerCallUUID !== callUUID.toLowerCase()) return;
    console.log("[CallKeepService] Completing stashed cold-start answer:", callTag(callUUID));
    this.pendingAnswerCallUUID = null;
    const entry = this.activeCalls.get(callUUID);
    if (entry) entry.answered = true;
    this.emit("callAnswered", { callId, callUUID });
  }

  // ===========================================================================
  // Call State Updates
  // ===========================================================================

  /**
   * Report that an OUTGOING call is connecting (ringing). This is what makes
   * CallKit activate the audio session during the CALLING phase so the app can
   * play ringback (CallKit does not play outgoing ringback itself).
   */
  reportOutgoingConnecting(callId: string): void {
    const call = this.getCallByCallId(callId);
    if (call?.isOutgoing) {
      RNCallKeep.reportConnectingOutgoingCallWithUUID(call.callUUID);
    }
  }

  // Android-only: the camera/mic foreground service that keeps capture alive in
  // the background. On iOS, CallKit owns the AVAudioSession (active across
  // backgrounding) and there is no background-camera path, so these are no-ops.
  startCallMediaService(_payload: { isVideo: boolean }): void {}
  stopCallMediaService(): void {}
  // iOS PiP is driven by the RTCView `iosPIP` prop (native
  // AVPictureInPictureController), not an imperative call — no-op here.
  setPipEnabled(_enabled: boolean, _isVideo: boolean): void {}
  exitPip(): void {}
  // iOS PiP renders the remote video natively (iosPIP) — no overlay needed.
  armPipOverlay(_payload: { name: string; startedAtMs: number; streamUrl?: string }): void {}
  updatePipStream(_streamUrl?: string): void {}
  disarmPipOverlay(): void {}
  // CallKit owns the iOS locked incoming-call surface — no over-keyguard flag.
  setShowWhenLocked(_enabled: boolean): void {}
  // CallKit owns the iOS incoming-call ring; there is no app-played ring to stop.
  stopIncomingCallRing(): void {}
  // CallKit plays the iOS incoming-call ring from the VoIP push; nothing to start.
  startIncomingCallRing(_callId: string): void {}

  /**
   * Report call connected
   */
  reportCallConnected(callId: string): void {
    const call = this.getCallByCallId(callId);
    if (call) {
      call.answered = true;
      if (call.isOutgoing) {
        // Transitions the CallKit outgoing call from connecting → connected.
        RNCallKeep.reportConnectedOutgoingCallWithUUID(call.callUUID);
      }
      RNCallKeep.setCurrentCallActive(call.callUUID);
      console.log("[CallKeepService] Reported call connected:", callTag(callId));
    }
  }

  /**
   * Report call ended
   */
  reportCallEnded(callId: string, reason: CallEndReason): void {
    // callId IS the CallKit UUID — the activeCalls map
    // is bookkeeping, NOT the source of truth. The native CXCallController's
    // call outlives JS lifetimes (metro reload mid-call, cold-start pushes
    // handled before this JS booted), so gating the native dismissal on a
    // map hit silently SKIPPED it whenever the map was empty: the system
    // call UI stayed live after the in-app hangup and the user had to end
    // the call a second time from the native surface.
    // Always report against the callId; CallKit no-ops unknown UUIDs.
    // A group ring's UUID is its own: the ring CallKit was given for
    // this call, when the map no longer holds it.
    const call = this.getCallByCallId(callId);
    const callUUID = call?.callUUID ?? this.ringUuidOf(callId);
    if (callUUID === null) {
      this.reportNoCallKitCall("report_end", callId);
      return;
    }
    this.forgetRing(callUUID);
    RNCallKeep.reportEndCallWithUUID(callUUID, this.mapEndReason(reason));
    if (call) {
      this.activeCalls.delete(call.callUUID);
      this.muteEcho.forget(call.callUUID);
    }
    console.log("[CallKeepService] Reported call ended:", callTag(callId));
  }

  /**
   * A call this service holds no CallKit call for, and whose id is not a CallKit UUID: a group
   * call's id (32 hex), once its ring is gone from the map — the user's own End on CallKit
   * removed it before the call manager's end reached here. Handing that id
   * to RNCallKeep made `NSUUID` nil, and CallKit threw inside a void native method: the
   * React Native turbo-module queue turned the exception into a crash of the whole app (five
   * crashes on the iPhone 13). There is no CallKit call to end; said, never sent.
   */
  private reportNoCallKitCall(action: "report_end" | "end", callId: string): void {
    logger.info("call.callkit_end_skipped", { action, callId, why: "no_callkit_call" });
  }

  /**
   * End a call (same map-is-not-truth rule as reportCallEnded).
   */
  endCall(callId: string): void {
    const call = this.getCallByCallId(callId);
    const callUUID = call?.callUUID ?? this.ringUuidOf(callId);
    if (callUUID === null) {
      this.reportNoCallKitCall("end", callId);
      return;
    }
    // Forgotten BEFORE the end: CallKit answers it with an End action, which
    // must not read as the user's decline of a ring it still remembers.
    this.forgetRing(callUUID);
    RNCallKeep.endCall(callUUID);
    if (call) {
      this.activeCalls.delete(call.callUUID);
      this.muteEcho.forget(call.callUUID);
    }
    console.log("[CallKeepService] Ended call:", callTag(callId));
  }

  /**
   * End all calls
   */
  endAllCalls(): void {
    this.rings.clear();
    RNCallKeep.endAllCalls();
    this.activeCalls.clear();
    console.log("[CallKeepService] Ended all calls");
  }

  /**
   * Set call on hold
   */
  setOnHold(callId: string, onHold: boolean): void {
    const call = this.getCallByCallId(callId);
    if (call) {
      RNCallKeep.setOnHold(call.callUUID, onHold);
    }
  }

  /**
   * Set muted
   */
  setMuted(callId: string, muted: boolean): void {
    const call = this.getCallByCallId(callId);
    if (call) {
      RNCallKeep.setMutedCall(call.callUUID, muted);
    }
  }

  /**
   * Update caller display
   */
  /**
   * The `call.ring` the app opened after the first unlock names a ring CallKit was given as
   * "Incoming call" (`rHash`): that CallKit call is this call from now on, under
   * its caller's name. An answer tapped on it meanwhile is driven now. False when no locked ring
   * has that hash.
   */
  adoptLockedRing(
    rHash: string,
    callId: string,
    callerUserId: string,
    callerName: string,
  ): boolean {
    for (const entry of this.activeCalls.values()) {
      if (entry.lockedRHash !== rHash) continue;
      entry.callId = callId;
      entry.callerUserId = callerUserId;
      const shown = callKitIdentity("callkit_adopt", callId, callerName, callerUserId);
      entry.callerName = shown.name;
      entry.lockedRHash = undefined;
      RNCallKeep.updateDisplay(entry.callUUID, shown.name, shown.handle);
      logger.info("call.ring_locked_adopted", {});
      if (this.pendingAnswerCallUUID === entry.callUUID.toLowerCase()) {
        this.pendingAnswerCallUUID = null;
        entry.answered = true;
        this.emit("callAnswered", { callId, callUUID: entry.callUUID });
      }
      return true;
    }
    return false;
  }

  /**
   * A ring's end from its push (`ring.end`, opened in JS):
   * the CallKit call ends only when it is the call the seal names AND rung by the caller it
   * names — or the seal is this account's own (another device of ours took the call). Anything
   * else ends nothing. Answers whether a call ended.
   */
  endRingFromPush(ring: {
    callId: string;
    /** The seal's ring id: a group ring's invitation, "" for a 1:1 ring. */
    ringId: string;
    callerUserId: string;
    ownDevice: boolean;
  }): boolean {
    // The ring the seal names: a group call's other invitations are other rings.
    const sameRing = (r: NativeRing) => (ringIdOf(r) ?? "") === ring.ringId;
    const found = this.getCallByCallId(ring.callId);
    const entry = found && sameRing(found.ring) ? found : undefined;
    if (!entry) {
      // A ring CallKit was given while no JS held it (a cold start, a restart): its record from
      // the AppDelegate's report names its caller.
      const reported = [...this.rings.values()].find(
        r => r.callId === ring.callId && sameRing(r.ring),
      );
      if (reported && (ring.ownDevice || reported.callerUserId === ring.callerUserId)) {
        this.reportCallEnded(ring.callId, ringEndReason(ring.ownDevice));
        this.emitRingEnded(ring.callId, reported.callUUID, ring.ownDevice);
        return true;
      }
      // The end came first: remembered, so its ring never rings.
      // MUTATION: forgotten — the ring that arrives a moment later rings for a call that is over.
      this.pruneEndedBeforeRing();
      // MUTATION: keyed on the call id alone — a group call's next invitation never rings.
      this.endedBeforeRing.set(ringMemoryKey(ring.callId, ring.ringId), {
        callerUserId: ring.ownDevice ? null : ring.callerUserId,
        at: Date.now(),
      });
      logger.info("call.ring_end_before_ring", {});
      return false;
    }
    if (entry.isOutgoing || entry.answered) return false;
    if (!ring.ownDevice && entry.callerUserId !== ring.callerUserId) {
      logger.warn("call.ring_end_caller_mismatch", {});
      return false;
    }
    if (this.pendingAnswerCallUUID === entry.callUUID.toLowerCase()) {
      this.pendingAnswerCallUUID = null;
    }
    this.reportCallEnded(ring.callId, ringEndReason(ring.ownDevice));
    this.emitRingEnded(ring.callId, entry.callUUID, ring.ownDevice);
    return true;
  }

  /**
   * The ring was ended from outside, and by whom (`NativeCallEnded.ringEnd`): the call manager
   * keeps it as answered elsewhere or missed, never as this user's hang-up.
   */
  private emitRingEnded(callId: string, callUUID: string, own: boolean): void {
    const ended: NativeCallEnded = { callId, callUUID, ringEnd: { own } };
    this.emit("callEnded", ended);
  }

  updateDisplay(callId: string, displayName: string, handle?: string): void {
    const call = this.getCallByCallId(callId);
    if (call) {
      const shown = callKitIdentity("callkit_update", callId, displayName, handle || callId);
      RNCallKeep.updateDisplay(call.callUUID, shown.name, shown.handle);
      // What CallKit shows is what this record says (a later present of the same call dedups on it).
      call.callerName = shown.name;
    }
  }

  // ===========================================================================
  // Audio
  // ===========================================================================

  /**
   * Check if audio session is active
   */
  async checkAudioSession(): Promise<boolean> {
    return await RNCallKeep.checkIfBusy();
  }

  // ===========================================================================
  // Utilities
  // ===========================================================================

  /**
   * Get VoIP token
   */
  getVoIPToken(): string | null {
    return this.voipToken;
  }

  /**
   * No-op on iOS: cold-start replays arrive via the async native bridge
   * (RNCallKeep/RNVoipPushNotification didLoadWithEvents + the
   * pendingAnswerCallUUID stash), which land after the overlay's listener
   * wiring by construction. The Android implementation consumes the persisted
   * notification action here.
   */
  async flushPendingCallActions(): Promise<void> {}

  async declineFromNotification(): Promise<null> {
    return null;
  }

  /**
   * No-op on iOS: there is no persisted-notification-action store to drain.
   * PushKit/CallKit cold-start replays arrive via the async native bridge, and
   * account switches do not leave a stale action here. Present only to satisfy
   * the shared ICallKeepService contract.
   */
  async discardPendingCallActions(): Promise<void> {}

  /** No-op on iOS: no persisted notification action (see `discardPendingCallActions`). */
  async flushPendingCallActionFor(_callId: string): Promise<void> {}

  /** No-op on iOS: CallKit owns its incoming call, and no launch waits on a replay. */
  pendingCallLaunchId(): string | null {
    return null;
  }

  async settleCallLaunch(_callId: string, _seated: boolean): Promise<void> {}

  /**
   * Check if there are active calls
   */
  hasActiveCalls(): boolean {
    return this.activeCalls.size > 0;
  }

  /**
   * Get active call by UUID
   */
  private getCallByUUID(callUUID: string): ActiveCall | undefined {
    // CallKit (NSUUID) reports UUIDs UPPERCASE in replayed/cached actions,
    // while our callIds (= callUUIDs) are lowercase v4 —
    // normalize so a cold-start answer replay can't miss the map.
    return this.activeCalls.get(callUUID) ?? this.activeCalls.get(callUUID.toLowerCase());
  }

  /**
   * Route a CallKit end action (the user pressed End or Decline; live event OR
   * cold-start replay).
   *
   * An INCOMING call the user never answered is a DECLINE, and goes to
   * the call manager's decline — it must reach the server and the caller, which
   * a plain end of the call never did. It is routed from here, not through an
   * event the overlay listens to: a replay at boot fires before any listener is
   * attached, and an event with no listener is lost. Anything else — an outgoing
   * call, one that was answered — is a hang-up, as before.
   *
   * A replayed End for a call this service holds no entry for is the cold start
   * in which the VoIP push that names the call has not been replayed yet: JS was
   * dead, so the call can only be one that rang, and the id is the CallKit UUID.
   * Whether the user had answered it first cannot be told, and the answer they
   * stashed is dropped with it. A live End for an unknown call is not ours.
   */
  private handleEndAction(callUUID: string, source: "live" | "replay"): void {
    const call = this.getCallByUUID(callUUID);
    if (call) {
      this.activeCalls.delete(call.callUUID);
      this.muteEcho.forget(call.callUUID);
      this.forgetRing(call.callUUID);
      if (!call.isOutgoing && !call.answered) {
        void this.declineIncoming(
          call.callUUID,
          call.callId,
          call.recipientUserId ?? null,
          call.ring,
        );
        return;
      }
      this.emit("callEnded", {
        callId: call.callId,
        callUUID: call.callUUID,
        reason: "ENDED_BY_USER",
      });
      return;
    }
    // A ring CallKit was given that this service holds no call for: the
    // AppDelegate's report of a push JS has not read yet (a cold start: the
    // report's answer is replayed before the End), or one whose push JS could
    // not seat. Its record says which call and which ring: a group
    // ring is declined as one, never read as a 1:1 call by its UUID.
    const known = this.rings.get(callUUID.toLowerCase());
    if (known) {
      this.forgetRing(known.callUUID);
      if (this.pendingAnswerCallUUID === known.callUUID) this.pendingAnswerCallUUID = null;
      void this.declineIncoming(known.callUUID, known.callId, known.recipientUserId, known.ring);
      return;
    }
    if (source === "live") return;
    const callId = callUUID.toLowerCase();
    // Answered, then ended, before JS booted: the stashed answer is spent.
    if (this.pendingAnswerCallUUID === callId) this.pendingAnswerCallUUID = null;
    if (isDerivedRingUuid(callId)) {
      // A group ring's (or a locked ring's) UUID is no call id: declined as a 1:1 call under it,
      // the decline named a call that does not exist and the ring rang on at the others until
      // its window ended. It waits for the report that names the ring (`takeDeclinedUnreported`).
      // MUTATION: declined as a 1:1 call by its UUID — "a group ring's End replayed before its
      // report is declined as that ring once the report names it" fails.
      this.pruneDeclinedUnreported();
      this.declinedUnreported.set(callId, Date.now());
      this.declined.declined(callId);
      logger.warn("call.native_decline_waits_for_report", { callUUID: callId });
      return;
    }
    void this.declineIncoming(callId, callId, null, DIRECT_RING);
  }

  private pruneDeclinedUnreported(): void {
    const cutoff = Date.now() - ENDED_BEFORE_RING_MS;
    for (const [id, at] of this.declinedUnreported) {
      if (at < cutoff) this.declinedUnreported.delete(id);
    }
  }

  /** Whether `callUUID` was declined before its report reached JS (and take it). */
  private takeDeclinedUnreported(callUUID: string): boolean {
    this.pruneDeclinedUnreported();
    return this.declinedUnreported.delete(callUUID.toLowerCase());
  }

  /**
   * The user declined `ring` of `callId`, shown under `callUUID`. A group ring's
   * decline is delivered NOW: iOS suspends the app moments after the
   * End on the lock screen, and the queued row went out only when the app next
   * ran — the others saw "Ringing…" for the server's whole window. So the
   * decline runs inside iOS background time, and the outbox row is driven to the
   * server before the time is given back (declineDelivery.ts). A 1:1 decline is
   * a `call.reject` deposit, sent when its ring opens: waited for inside
   * the same background time.
   */
  private async declineIncoming(
    callUUID: string,
    callId: string,
    account: string | null,
    ring: NativeRing,
  ): Promise<void> {
    this.declined.declined(callUUID);
    const ringLog = ringFields(ring);
    let backgroundTask: string | null = null;
    // Both kinds of ring: a 1:1 decline is a reject deposit sent when its ring opens.
    try {
      backgroundTask = await beginBackgroundTime("call-decline");
    } catch (err) {
      // Not having it is said, never assumed away: the decline still goes, in
      // whatever time iOS leaves the app.
      logger.warn("call.decline_background_time_unavailable", { callId, error: String(err) });
    }
    try {
      const { declineFromNativeSurface } = await import("../managers/CallManager");
      const outcome = await declineFromNativeSurface(callId, account, ring);
      // `held` is the one outcome that is not done: in memory only, lost if the
      // process dies before a manager with infra records it.
      if (outcome === "held") logger.warn("call.native_decline", { callId, ...ringLog, outcome });
      else logger.info("call.native_decline", { callId, ...ringLog, outcome });
      if (ring.kind === "direct" && outcome === "queued") {
        // The ring opens at the pull the decline asked for, and its reject goes then.
        const { deliverDirectDeclineNow } = await import("../managers/declineDelivery");
        const delivered = await deliverDirectDeclineNow(
          callId,
          backgroundTask ? DECLINE_DELIVERY_BACKGROUND_MS : DECLINE_DELIVERY_FOREGROUND_MS,
        );
        logger.info("call.decline_delivered", {
          delivered,
          backgroundTime: backgroundTask !== null,
        });
      }
      if (ring.kind === "mesh" && (outcome === "queued" || outcome === "held")) {
        const { deliverMeshDeclineNow } = await import("../managers/declineDelivery");
        const delivered = await deliverMeshDeclineNow(
          { callId, ringId: ring.ringId, account },
          backgroundTask ? DECLINE_DELIVERY_BACKGROUND_MS : DECLINE_DELIVERY_FOREGROUND_MS,
        );
        const fields = { callId, ...ringLog, delivered, backgroundTime: backgroundTask !== null };
        if (delivered === "sent") logger.info("call.mesh.decline_delivered", fields);
        else logger.warn("call.mesh.decline_delivered", fields);
      }
    } catch (err) {
      logger.error("call.native_decline_failed", { callId, ...ringLog, error: String(err) });
    } finally {
      if (backgroundTask) endBackgroundTime(backgroundTask);
    }
  }

  /**
   * Remember a ring CallKit was given under `callUUID`, from the AppDelegate's
   * report (its push payload, as RNCallKeep hands it back). The UUID is derived
   * again here: a disagreement is the AppDelegate and this file naming one ring
   * two ways — said, and the ring not taken on a guess.
   *
   * The ring is recorded at once (an End that follows maps its UUID); whose it is — the tag `t`
   * mapped on this phone (`ringAccount.ts`), never a wake's `recipientUserId` — is filled in when
   * the tag table answers, and a decline made before this report reached JS is replayed only then,
   * under that account. Unmapped, the ring names no account and its decline takes the manager's.
   */
  private noteReportedPush(callUUID: string, payload: unknown): Promise<void> | null {
    if (typeof payload !== "object" || payload === null) return null;
    const data = payload as Record<string, unknown>;
    if (typeof data.callId !== "string" || data.callId === "") return null;
    let ring: NativeRing;
    try {
      ring = ringOfPush(data);
    } catch (err) {
      logger.error("call.callkit_ring_unreadable", { callUUID, error: String(err) });
      return null;
    }
    const derived = callKitUuidOf(data.callId, ring);
    if (derived !== callUUID.toLowerCase()) {
      logger.error("call.callkit_ring_uuid_mismatch", {
        callUUID,
        derived,
        callId: data.callId,
        ringId: ringIdOf(ring),
      });
      return null;
    }
    const callerUserId = typeof data.callerUserId === "string" ? data.callerUserId : null;
    this.rememberRing({
      callUUID: derived,
      callId: data.callId,
      ring,
      recipientUserId: null,
      callerUserId,
    });
    const named = this.nameReportedRing(derived, data);
    if (this.takeDeclinedUnreported(derived)) {
      // Declined before this report reached JS: the record names the ring (and its account) now.
      return named.then(() => this.handleEndAction(derived, "replay"));
    }
    if (this.takeEndedBeforeRing(data.callId, ringIdOf(ring) ?? "", callerUserId)) {
      logger.info("call.ring_ended_before_it_rang", {});
      this.reportCallEnded(data.callId, "REMOTE_HANGUP" as CallEndReason);
    }
    return named;
  }

  /** The account of a recorded ring, from its tag: written into the record while it is held. */
  private async nameReportedRing(callUUID: string, data: Record<string, unknown>): Promise<void> {
    const ringAccount = await ringAccountOf(data, { accountForTag: accountForWakeTag });
    if (ringAccount.kind === "tag_unknown" || ringAccount.kind === "tag_store_unreadable") {
      logger.warn("call.ring_account_unread", { why: ringAccount.kind });
    }
    const record = this.rings.get(callUUID);
    if (record) record.recipientUserId = ringAccountId(ringAccount);
  }

  private pruneEndedBeforeRing(): void {
    const cutoff = Date.now() - ENDED_BEFORE_RING_MS;
    for (const [id, e] of this.endedBeforeRing) if (e.at < cutoff) this.endedBeforeRing.delete(id);
  }

  /**
   * A ring whose end came first: true when `callId` from `callerUserId` was ended inside the
   * window (by that caller, or by this account's own word), and the record is spent.
   */
  private takeEndedBeforeRing(
    callId: string,
    ringId: string,
    callerUserId: string | null | undefined,
  ): boolean {
    this.pruneEndedBeforeRing();
    const key = ringMemoryKey(callId, ringId);
    const e = this.endedBeforeRing.get(key);
    if (!e) return false;
    if (e.callerUserId !== null && e.callerUserId !== callerUserId) return false;
    this.endedBeforeRing.delete(key);
    return true;
  }

  private rememberRing(record: RingRecord): void {
    const id = record.callUUID.toLowerCase();
    this.rings.delete(id);
    this.rings.set(id, { ...record, callUUID: id });
    if (this.rings.size > RINGS_MAX) {
      const oldest = this.rings.keys().next().value;
      if (oldest !== undefined) this.rings.delete(oldest);
    }
  }

  private forgetRing(callUUID: string): void {
    this.rings.delete(callUUID.toLowerCase());
  }

  /**
   * The newest ring CallKit was given for `callId`; else the call id itself when it IS a CallKit
   * UUID (a 1:1 call's); else null — a group call's id is never a CallKit UUID, and
   * CallKit given one throws natively (`reportNoCallKitCall`).
   * MUTATION: the group call's id returned — "an end after the user's own End on a group ring"
   * hands RNCallKeep a non-UUID again.
   */
  private ringUuidOf(callId: string): string | null {
    let uuid: string | null = CALLKIT_UUID.test(callId) ? callId : null;
    for (const r of this.rings.values()) if (r.callId === callId) uuid = r.callUUID;
    return uuid;
  }

  /**
   * A newer invitation into a group call whose earlier ring is still on
   * CallKit here (its end never reached this phone): the earlier ring is over
   * on the server, so it is ended here, under its own UUID, before the new one
   * is shown. A 1:1 call has one UUID and never has an earlier ring.
   */
  private supersedeOlderRing(callId: string, callUUID: string): void {
    const older = this.getCallByCallId(callId);
    if (!older || older.callUUID === callUUID || older.ring.kind !== "mesh") return;
    logger.info("call.callkit_ring_superseded", {
      callId,
      ringId: older.ring.ringId,
    });
    this.activeCalls.delete(older.callUUID);
    this.muteEcho.forget(older.callUUID);
    this.forgetRing(older.callUUID);
    RNCallKeep.reportEndCallWithUUID(older.callUUID, CK_END_REASON_REMOTE_ENDED);
  }

  /**
   * Route a CallKit answer action (live event OR cold-start replay) to the JS
   * call. If the call isn't seated in JS yet — the answer raced the boot/push
   * replay, the exact cold-start ordering — STASH it; handleVoIPNotification
   * completes it the moment the call seats. Without the stash an early answer
   * was silently dropped (`if (call)` guard) and the callee sat RINGING.
   */
  private handleAnswerAction(callUUID: string): void {
    console.log("[CallKeepService] Call answered:", callTag(callUUID));
    const call = this.getCallByUUID(callUUID);
    if (call) {
      call.answered = true;
      this.emit("callAnswered", { callId: call.callId, callUUID: call.callUUID });
      return;
    }
    console.log(
      "[CallKeepService] Answer arrived before the call was seated — stashing:",
      callTag(callUUID),
    );
    this.pendingAnswerCallUUID = callUUID.toLowerCase();
  }

  /**
   * Get active call by call ID
   */
  private getCallByCallId(callId: string): ActiveCall | undefined {
    for (const call of this.activeCalls.values()) {
      if (call.callId === callId) {
        return call;
      }
    }
    return undefined;
  }

  /**
   * Map end reason to CallKit reason
   */
  private mapEndReason(reason: CallEndReason): number {
    // CXCallEndedReason:
    // 1 = failed, 2 = remoteEnded, 3 = unanswered, 4 = answeredElsewhere, 5 = declinedElsewhere
    switch (reason) {
      case "FAILED":
      case "NETWORK_ERROR":
        return 1;
      case "ENDED_BY_REMOTE":
        return 2;
      case "TIMEOUT":
      case "NO_ANSWER":
        return 3;
      case "ANSWERED_ELSEWHERE":
        return 4;
      // DECLINED_ELSEWHERE: declined on another device of the account, what CallKit's
      // recents says. MUTATION: mapped to remoteEnded — the recents show the caller hung up.
      case "DECLINED":
      case "BUSY":
      case "DECLINED_ELSEWHERE":
        return 5;
      default:
        return 2;
    }
  }

  // ===========================================================================
  // Cleanup
  // ===========================================================================

  /**
   * Cleanup
   */
  cleanup(): void {
    // Note: VoipPushNotification and RNCallKeep removeEventListener may need handler references
    // For now, we'll just clear our internal state

    this.activeCalls.clear();
    this.isInitialized = false;
    this.removeAllListeners();

    console.log("[CallKeepService] Cleanup complete");
  }
}

// =============================================================================
// Export
// =============================================================================

export function getCallKeepService(): ICallKeepService {
  return CallKeepService.getInstance();
}

export default CallKeepService;
