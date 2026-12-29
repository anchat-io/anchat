/**
 * Global Call Overlay
 * Shows floating mini-player for active calls and incoming call modal
 * This component should be rendered at the root level to appear over all screens
 */

import { isCalleeDeclined, isCallNotPlaceable } from "@/calling/calleeDeclined";
import { alertRingLimited } from "@/calling/callNotStartedAlert";
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  blockFailedNotice,
  callScreenshotDecision,
  RING_BLOCK_WAIT_MS,
  ringModalMayShow,
  subscribeCallScreenshotDecision,
} from "@/features/screenshotBlock/callScreenshotGuard";
import {
  screenCaptureState,
  subscribeScreenCapture,
} from "@/features/screenshotBlock/ScreenCaptureBridge";
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Dimensions,
  Platform,
  // The app-lock gate deliberately suppresses the lock while a call surface
  // covers the app, so gating this Modal would re-create the black-screen
  // class. This one must NOT use LockAwareModal.
  // eslint-disable-next-line no-restricted-imports
  Modal,
  DeviceEventEmitter,
  AppState,
} from "react-native";
import { showAlert } from "@/shared/alert";
import { useKeyguardLocked } from "@/features/auth/appLock/keyguardLocked";
import { explainDenied } from "@/infrastructure/permissions";
import { humanizeCallError, formatUserError } from "@/shared/errorMessages";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  withSpring,
  withRepeat,
  Easing,
} from "react-native-reanimated";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import { BlurView } from "expo-blur";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { useSafeAreaInsets } from "react-native-safe-area-context";
// Same call-surface exemption as the Modal above: the lock is deliberately
// suppressed while a call covers the app, so this Portal must NOT be gated.
// eslint-disable-next-line no-restricted-imports
import { Portal } from "@/ui/Portal";
import { FullWindowOverlay } from "react-native-screens";

// iOS 26+ Liquid Glass availability — true only on OS builds that support the
// native glass material. Everywhere else (older iOS, Android) falls back to
// BlurView, matching the app-wide convention (SearchBar, SelectionActionBar…).
const hasGlassSupport = isLiquidGlassAvailable();

// Platform-specific overlay component
// iOS: FullWindowOverlay creates a separate native UIWindow that renders above all content
// Android: FullWindowOverlay doesn't work (just renders a View), so we use Portal with
//          absolute positioning and high elevation to render above other content
const OverlayContainer =
  Platform.OS === "ios"
    ? ({ children, style }: { children: React.ReactNode; style?: any }) => (
        <Portal>
          <FullWindowOverlay>
            <View style={[{ flex: 1 }, style]} pointerEvents="box-none">
              {children}
            </View>
          </FullWindowOverlay>
        </Portal>
      )
    : ({ children, style }: { children: React.ReactNode; style?: any }) => (
        // On Android, use Portal to render at root level with high elevation
        // This ensures the mini player appears above all other content
        <Portal>
          <View
            style={[StyleSheet.absoluteFill, { elevation: 999, zIndex: 999 }, style]}
            pointerEvents="box-none"
          >
            {children}
          </View>
        </Portal>
      );

// Transient overlay that must NOT spin up a separate native UIWindow. On iOS,
// FullWindowOverlay creates its own UIWindow; mounting/unmounting one on EVERY
// call end raced with the call screen's navigation-back (~1.5s) and could leave
// a stuck opaque UIWindow — a black screen recoverable only by killing the app
// (iOS-only, audio + video, intermittent). A plain Portal + absolute
// view renders inside the RN root with no separate native window. Used for the
// call-ended toast (pointerEvents none — nothing to capture). The mini-player
// keeps OverlayContainer/FullWindowOverlay on purpose: a minimized call
// legitimately floats above other app screens, and it does not mount on every
// call end the way the toast does.
const PlainOverlayContainer = ({ children, style }: { children: React.ReactNode; style?: any }) => (
  <Portal>
    <View
      style={[StyleSheet.absoluteFill, { elevation: 999, zIndex: 999 }, style]}
      pointerEvents="box-none"
    >
      {children}
    </View>
  </Portal>
);
import { IconSymbol, UserAvatar } from "@/ui";
import { useAuthUser } from "@/shared/hooks";
import { useProfile } from "@/presentation/hooks/useProfile";
import { logger } from "@/infrastructure/logger";
import { callTag } from "@/infrastructure/logger/callTag";
import { useCallStore, type CallStore } from "../state/callStore";
import { useCallKeepAwake } from "../hooks/useCallKeepAwake";
import { useDeviceServing } from "@/providers/useDeviceServing";
import {
  CallManagerUnseatedError,
  getCallManager,
  initializeCallManager,
  peekCallManager,
} from "../managers/CallManager";
import {
  AccountInitGate,
  initStillWanted,
  shouldRetryCutShortInit,
} from "../managers/AccountInitGate";
import { WiringSlot, type ListenerScope } from "../managers/ListenerScope";
import { sendBestEffort } from "../managers/CallSignaling";
import { TurnUnavailableError, turnFailureText } from "@/infrastructure/turn";
import { isOtherCallInTheWay } from "../systemLine";
import { alertIfOtherCallInTheWay } from "../otherCallAlert";

// Accept-side TURN preflight failures throw (P2PCallHandler.acceptCall) while
// the call is still RINGING, so the call:error "Couldn't connect" alert (which
// fires only for CALLING/CONNECTING setup) never shows — the call just dies
// silently from the callee's perspective. Surface the truth at the accept
// catch sites instead.
function alertIfCallingUnavailable(error: unknown): void {
  // Another call holds the microphone and could not be put on hold (Android): the call keeps
  // ringing, and is answered once that call has ended. Said once per refusal.
  if (alertIfOtherCallInTheWay(error)) return;
  if (error instanceof TurnUnavailableError) {
    // The day's TURN limit is said by name (decision D6); anything else is "unavailable".
    const text = turnFailureText(error.reason);
    showAlert(text.title, text.body);
  }
}
import {
  selectFormattedDuration,
  selectHasActiveCall,
  selectShouldShowMiniPlayer,
} from "../state/callStore";

// The debugger console's call helper (development builds only; see the module).
if (__DEV__) installCallDebugGlobals(getCallManager);

import type { CallEndReason, Call, VideoConsentAnswer } from "../types/CallTypes";
import { getCaller, isIncomingRinging, CallState, nativeCallIdOf } from "../types/CallTypes";
import { CALL_TILE_EVENTS, syncCallTiles } from "../mesh/callTilesSync";
import { meshRingWith } from "../mesh/meshParticipants";
import { callEndedText } from "../callEndedText";
import { SpaceCallError } from "../managers/handlers/GroupCallHandler";
import { SfuAuthRequiredError, SfuIdentityError } from "../managers/sfuErrors";
import { spaceDepsOf } from "@/core/use-cases/spaces";
import { getLocalFirstInfra, tryGetLocalFirstInfra } from "@/infrastructure/CompositionRoot";
// Re-enabled 2026-05-21 after adding the PKPushRegistry delegate methods to
// ios/AnChatDev/AppDelegate.swift. The earlier cold-start crash was
// caused by iOS calling pushRegistry callbacks on an AppDelegate that
// didn't conform to PKPushRegistryDelegate. Native AppDelegate now also
// performs early voipRegistration() so the device's PushKit token is
// reachable before JS bridge starts (cold-start race fix per RNVPN README).
import { getCallKeepService } from "../native/CallKeepService";
import type { NativeCallEnded } from "../native/CallKeepService.types";
import { expandCall } from "../expandCall";
import { installCallDebugGlobals } from "../dev/callDebugGlobals";

// Call audio (session, route, ringback/ringtone/busy/ended tones) is owned end
// to end by CallAudioController (src/calling/audio), instantiated by CallManager
// and driven declaratively off call state. This component no longer touches the
// audio session.

// =============================================================================
// Types
// =============================================================================

interface GlobalCallOverlayProps {
  userId?: string;
}

// =============================================================================
// Constants
// =============================================================================

const { height: SCREEN_HEIGHT } = Dimensions.get("window");
const MINI_PLAYER_HEIGHT = 60;
const MINI_PLAYER_VERTICAL_PADDING = 70; // Distance from top/bottom edges

// A persisted pending call action (Android: the incoming-call notification
// Accept/decline/open stashed by the native trampoline) is a COLD-START
// artifact: it must be replayed exactly once, by the first CallManager init of
// the process, for the account that was active when it was written. The overlay
// init effect re-runs on every account switch (same process), and each run ends
// by flushing pending actions — so without this guard an account switch replays
// a persisted action that belonged to the PREVIOUS account/an already-ended
// call, seating a phantom incoming call that dies via NO_ANSWER (bug: switching
// to a fresh account briefly showed a failed call). Module scope is shared
// across every overlay instance in the JS runtime, so this is per-process.
let didReplayColdStartCallActions = false;

// =============================================================================
// Component
// =============================================================================

export function GlobalCallOverlay({ userId: propUserId }: GlobalCallOverlayProps) {
  const router = useGuardedRouter();
  const insets = useSafeAreaInsets();
  const { userId: authUserId } = useAuthUser();
  // Screenshot Block's decision for the ringing call and the native block's state: the
  // in-app ring's window opens only once the flag it needs has landed (`ringModalMayShow`).
  const screenshotDecision = useSyncExternalStore(
    subscribeCallScreenshotDecision,
    callScreenshotDecision,
    callScreenshotDecision,
  );
  const captureState = useSyncExternalStore(
    subscribeScreenCapture,
    screenCaptureState,
    screenCaptureState,
  );
  // Locked, or the app not in front: the ring never waits for the block (`ringModalMayShow`).
  const keyguardLocked = useKeyguardLocked();
  const [appActive, setAppActive] = useState(AppState.currentState === "active");
  useEffect(() => {
    const sub = AppState.addEventListener("change", s => setAppActive(s === "active"));
    return () => sub.remove();
  }, []);
  // Which accounts have an init in flight; one account's init never blocks, or
  // is ended by, another's (AccountInitGate).
  const initGate = useMemo(() => new AccountInitGate(), []);
  // The one live wiring of the manager and the native call surface. The manager of
  // an account is reused, so a second init run must not wire a second set: each
  // wiring takes the previous one off first, and unmount takes the last off.
  const wiring = useMemo(() => new WiringSlot(), []);
  useEffect(() => {
    wiring.arm();
    return () => wiring.dispose();
  }, [wiring]);
  // Bumped when an init was cut short for the account still serving: the init
  // effect runs again for it.
  const [initRetry, setInitRetry] = useState(0);
  const acceptingCallRef = useRef(false);

  // Use prop userId if provided, otherwise use auth userId
  const userId = propUserId || authUserId;
  // Calls are a member's: a device on its way in (recovery words, a join
  // waiting for approval) takes none.
  const deviceServing = useDeviceServing(userId || undefined);

  // A video call keeps the screen on. Mounted here, once, because this
  // component lives for the whole call, minimized included.
  useCallKeepAwake();

  // Get current user's profile for caller name/avatar
  const { profile: currentUserProfile } = useProfile({
    userId: userId || "",
    enableRealtime: false,
  });

  // Store profile in ref for use in async callbacks
  const currentUserProfileRef = React.useRef(currentUserProfile);
  React.useEffect(() => {
    currentUserProfileRef.current = currentUserProfile;
  }, [currentUserProfile]);

  // Store state - declare these BEFORE the useEffect that uses them
  const callState = useCallStore((state: CallStore) => state.callState);
  const currentCall = useCallStore((state: CallStore) => state.currentCall);
  // Incoming-call modal visibility derives from currentCall — RINGING +
  // direction=INCOMING is the pre-pickup phase. Replaces the legacy
  // parallel `incomingCall` callStore field (dropped in v(B) refactor).
  const isIncoming = !!currentCall && isIncomingRinging(currentCall);
  // Android's in-app ring waits for Screenshot Block at most RING_BLOCK_WAIT_MS, timed per call
  // from when it is first ringing here (`ringModalMayShow`).
  const ringingCallId =
    Platform.OS === "android" && currentCall && isIncoming ? currentCall.callId : null;
  const [ringWait, setRingWait] = useState<{ callId: string; since: number; over: boolean } | null>(
    null,
  );
  useEffect(() => {
    if (!ringingCallId) {
      setRingWait(null);
      return;
    }
    setRingWait({ callId: ringingCallId, since: Date.now(), over: false });
    const timer = setTimeout(
      () => setRingWait(w => (w?.callId === ringingCallId ? { ...w, over: true } : w)),
      RING_BLOCK_WAIT_MS,
    );
    return () => clearTimeout(timer);
  }, [ringingCallId]);
  const isMinimized = useCallStore((state: CallStore) => state.isMinimized);
  // The mini player rescues a live call that is not on screen, so it is derived
  // from exactly that — one value, read by BOTH the render and the slide-in
  // animation below. See selectShouldShowMiniPlayer for why not `isMinimized`.
  const shouldShowMiniPlayer = useCallStore(selectShouldShowMiniPlayer);
  const duration = useCallStore(selectFormattedDuration);
  const setMinimized = useCallStore((state: CallStore) => state.setMinimized);

  // Get zustand store actions for syncing CallManager events
  const setCurrentCall = useCallStore((state: CallStore) => state.setCurrentCall);
  const setCallState = useCallStore((state: CallStore) => state.setCallState);
  const setLocalStream = useCallStore((state: CallStore) => state.setLocalStream);
  const addRemoteStream = useCallStore((state: CallStore) => state.addRemoteStream);
  const resetCallState = useCallStore((state: CallStore) => state.resetCallState);
  const setRemoteVideoEnabled = useCallStore((state: CallStore) => state.setRemoteVideoEnabled);
  const setRemoteAudioMuted = useCallStore((state: CallStore) => state.setRemoteAudioMuted);

  // Android: keep the over-keyguard grant SCOPED to a LIVE,
  // non-minimized call. MainActivity's manifest grants nothing; a COLD + LOCKED
  // incoming call comes up over the keyguard by the native launch grant
  // (KeyguardCallGrant: the call trampoline's nonce, claimed in onCreate), and the
  // activity is demoted natively whenever no grant holds. The runtime `false`
  // releases the seated call's grant. iOS: setShowWhenLocked is a no-op.
  // Screenshots are untouched (no FLAG_SECURE).
  //   • 450: minimizing a live call must drop behind the keyguard (audio keeps
  //     going via the call notification), not leave the whole app on top of it.
  //     Clearing the grant alone does not (device capture 26/11, Pixel 10): on a
  //     locked phone the native grant sends the task back when it is withdrawn
  //     (KeyguardCallGrant.project). The expand holds it again (expandCall.ts).
  useEffect(() => {
    if (isMinimized) {
      try {
        getCallKeepService().setShowWhenLocked(false);
      } catch (err) {
        console.warn("[GlobalCallOverlay] demote showWhenLocked on minimize failed:", err);
      }
    }
  }, [isMinimized]);
  //   • 449: when the app leaves the foreground with NO active call, demote so a
  //     later phone-lock + wake shows the keyguard, not the app. Skipped while a
  //     call is live — a cold-locked incoming call is foreground WITH a call, so
  //     it is never demoted here (the ring path re-grants true).
  useEffect(() => {
    const sub = AppState.addEventListener("change", state => {
      if (
        (state === "background" || state === "inactive") &&
        !selectHasActiveCall(useCallStore.getState())
      ) {
        try {
          getCallKeepService().setShowWhenLocked(false);
        } catch {
          // non-critical native UI hint
        }
      }
    });
    return () => sub.remove();
  }, []);

  // Dedup the "Couldn't connect" Alert so a single failed call setup that emits
  // call:error more than once (e.g. group: initiate-catch + SFU error) shows one Alert.
  const lastErrorAlertCallIdRef = useRef<string | null>(null);
  // Who this device has re-sent its media state to, by `${callId}:${userId}`.
  const mediaStateSentRef = useRef(new Set<string>());
  // A TRANSIENT setup error raised while the call is still
  // CALLING/CONNECTING is stashed here instead of alerting immediately — a
  // slow-but-progressing connect may still reach CONNECTED. The teardown effect
  // shows it only if the call actually gives up (currentCall cleared without
  // reaching CONNECTED), and drops it if the call connects.
  const pendingConnectErrorRef = useRef<{ callId: string; message: string } | null>(null);

  // Resolve a deferred setup error against the call's actual outcome.
  // On CONNECTED the transient error resolved itself → drop it (no alert). When
  // the call tears down (currentCall cleared) with a still-pending error, the
  // call gave up without connecting (e.g. the CONNECT_TIMEOUT fired) → surface
  // "Couldn't connect" now, on the real teardown rather than mid-connect.
  useEffect(() => {
    if (callState === CallState.CONNECTED) {
      pendingConnectErrorRef.current = null;
      return;
    }
    if (!currentCall && pendingConnectErrorRef.current) {
      const pending = pendingConnectErrorRef.current;
      pendingConnectErrorRef.current = null;
      showAlert("Couldn't connect", formatUserError(humanizeCallError(pending, "CALL-001")));
    }
  }, [callState, currentCall]);
  const setHostVideoEnabled = useCallStore((state: CallStore) => state.setHostVideoEnabled);
  const removeRemoteStream = useCallStore((state: CallStore) => state.removeRemoteStream);
  const addGroupParticipant = useCallStore((state: CallStore) => state.addGroupParticipant);
  const removeGroupParticipant = useCallStore((state: CallStore) => state.removeGroupParticipant);
  const setIsCallHost = useCallStore((state: CallStore) => state.setIsCallHost);
  const setAudioMuted = useCallStore((state: CallStore) => state.setAudioMuted);
  const setVideoEnabled = useCallStore((state: CallStore) => state.setVideoEnabled);
  const setSpeakerOn = useCallStore((state: CallStore) => state.setSpeakerOn);

  // Caller avatar encryption settings derived from the unified-participants
  // Map on currentCall (CallManager.resolveUserProfile populates it once at
  // call construction — no N+1 lookup here).
  const callerAvatarSettings = useMemo(() => {
    if (!currentCall || currentCall.state !== "RINGING") {
      return { encryptionKey: undefined as string | undefined, isUserAvatar: false };
    }
    const caller = getCaller(currentCall);
    return {
      encryptionKey: caller?.avatarEncryptionKey,
      isUserAvatar: caller?.isUserAvatar ?? false,
    };
  }, [currentCall]);

  // Initialize CallManager once the account is live.
  // Don't wait for profile - start listening for calls immediately
  // Profile data is used for caller display name but is not required
  //
  // Gated on the LIVE account, not on the infra existing: during signup
  // (`pending_encryption`) the infra is up for the onboarding steps, and an
  // init then fetched TURN for an unfinished account — refused by the server,
  // and the refusal once read as "finalize now".
  const servingNow = useRef({ userId, deviceServing });
  servingNow.current = { userId, deviceServing };

  useEffect(() => {
    if (!userId || !deviceServing || !initGate.begin(userId)) return;

    const init = async () => {
      let cutShort = false;
      // The call launch this init settles (Android, CallLaunch.kt), read BEFORE anything that
      // can throw, so every exit of this init settles it: the replay over (seated or not), a
      // failed init, an init cut short. Settled by its own id: a launch of another call begun
      // meanwhile is the live path's to settle, never this one's.
      const launchToSettle = getCallKeepService().pendingCallLaunchId();
      // The manager this init seated or adopted, once it exists: what it holds at the settle is
      // whether the launch's call is seated.
      let initManager: { isInCall(): boolean } | null = null;
      try {
        console.log("[GlobalCallOverlay] 🔧 Initializing CallManager for incoming calls");
        console.log("[GlobalCallOverlay] 🔧 userId:", userId);
        const infra = getLocalFirstInfra();
        const manager = await initializeCallManager({
          userId,
          displayName:
            currentUserProfile?.display_name || currentUserProfile?.username || undefined,
          avatarUrl: currentUserProfile?.profile_picture_url || undefined,
          // Providers, resolved per use. The CallManager can be asked for again
          // while its account's infra is momentarily absent (session recovery),
          // and initializeCallManager keeps the seated manager of the account
          // (it does not rebuild it), so it must read the infra standing at the
          // time of each use. Handing it `infra.rpc` froze it onto the client
          // that had just been stopped. The infra of an account is replaced only
          // by infraLifecycle, which resets the manager first. See
          // CallManagerConfig.rpc.
          turnService: () => getLocalFirstInfra().turnService,
          rpc: () => getLocalFirstInfra().rpc,
          spaces: () => spaceDepsOf(getLocalFirstInfra()),
          hasInfra: () => tryGetLocalFirstInfra() !== null,
        });
        initManager = manager;
        // The previous wiring (a re-run for the same manager) comes off at the
        // moment this one goes on, and not before: `wire()` is first called after
        // the last await below, so a live call's events never go unheard in
        // between.
        let scope: ListenerScope | null = null;
        const wire = (): ListenerScope => scope ?? (scope = wiring.begin());
        // Asked after the last await in front of the wiring: a slow init can
        // resume after a newer run (another account's, or this account's after a
        // sign-out and in) has wired. Wiring then would take that run's listeners
        // off and attach them to a manager that was cleaned, and the native
        // Accept would go to it.
        const stillWanted = (): boolean =>
          initStillWanted({
            userId,
            manager,
            seated: peekCallManager(),
            serving: servingNow.current,
            wiringDisposed: wiring.isDisposed(),
          });
        console.log("[GlobalCallOverlay] ✅ CallManager initialized and ready!");
        console.log("[GlobalCallOverlay] ✅ User is now subscribed to incoming calls");

        // Boot reconcile for dangling local ACTIVE history rows (a Space this
        // device sat in when the app died). Fire-and-forget: a repair of stale
        // rows must never delay call readiness.
        // And the missed-call ids a sibling sent that have expired (local 0339).
        void import("@/calling/services/CallHistoryService").then(
          ({ reconcileDanglingActiveCalls, purgeExpiredCallsSeenElsewhere }) =>
            Promise.all([reconcileDanglingActiveCalls(), purgeExpiredCallsSeenElsewhere()]),
        );

        if (__DEV__) {
          // Dev-only TURN relay probe — run `relayProbe()` from the debugger
          // console to verify the relay actually binds (companion to
          // scripts/dev/call-preflight.mjs). See src/calling/dev/relayProbe.ts.
          const { runRelayProbe } = await import("../dev/relayProbe");
          (globalThis as Record<string, unknown>).relayProbe = () =>
            runRelayProbe(infra.turnService);
        }

        // Initialize CallKeep on BOTH platforms. iOS: CallKit + VoIP PushKit
        // (AppDelegate provides the PKPushRegistry delegate methods). Android:
        // the ntfy call-notification implementation — wires the module's
        // onCallPush events and consumes the persisted notification action
        // (cold-start accept), so it MUST run after initializeCallManager
        // above. The callAnswered/callEnded listeners are shared: both
        // platform implementations emit the same events (iOS from CallKit
        // actions, Android from notification actions) — keeping them inside an
        // iOS gate dead-ended the Android implementation.
        try {
          const callKeep = getCallKeepService();
          const voipToken = await callKeep.initialize({
            appName: "AnChat",
            supportsVideo: true,
            // PRIVACY: never log AnChat calls into the iOS Phone Recents —
            // Recents sync to iCloud, leaking who-called-whom + when (call
            // metadata) off-device. AnChat is privacy-first; the in-app call
            // history is the only call log. (CXProviderConfiguration
            // .includesCallsInRecents=false, iOS 11+.)
            includesCallsInRecents: false,
            // Single-call semantics: CallManager rejects a
            // second incoming call as busy, so a second CallKit group can
            // never be legitimate. groups=2 also let a ghost native call
            // (survived JS reload) silently coexist with the next outgoing
            // start as a "second call" — the multi-call system surface over
            // our in-app UI (see sweepStaleNativeCalls).
            maximumCallGroups: 1,
            maximumCallsPerCallGroup: 1,
          });
          if (Platform.OS === "ios") {
            console.log(
              "[GlobalCallOverlay] CallKeep initialized, VoIP token:",
              voipToken ? "received" : "pending (will fire via register event)",
            );
          }

          if (!stillWanted()) {
            console.warn("[GlobalCallOverlay] init no longer wanted after CallKeep initialize");
            cutShort = true;
            return;
          }

          wire().on(callKeep, "callAnswered", async ({ callId }) => {
            console.log("[GlobalCallOverlay] Native surface: call answered:", callTag(callId));
            try {
              // Snapshot identity BEFORE the accept transition (mirror of
              // handleAcceptCall) — needed for the navigation params.
              const current = manager.getCurrentCall();
              const callInfo =
                current && current.callId === callId
                  ? {
                      callId: current.callId,
                      conversationId: current.conversationId,
                      callerId: current.callerId,
                      callType: current.callType,
                    }
                  : null;
              // Navigate to the call screen. A native-surface answer (iOS
              // CallKit banner/lock screen, Android notification Accept) has
              // no in-app modal flow behind it — without this push the call
              // ran CONNECTED with NO UI on the callee (the 2026-06-11
              // "connected but no screen on the receiving device" report).
              // The in-app modal path does its own push in handleAcceptCall.
              //
              // BEFORE the accept, not after: acceptCall runs the
              // media-permission gate (which can raise an OS dialog and wait
              // unbounded) and the TURN preflight before it reaches CONNECTING —
              // seconds. Awaiting it first left the user staring at whatever app
              // screen was last rendered until the call surface finally slid up,
              // exposing chat content on Android (iOS never showed it because
              // CallKit's native UI covers the app). Painting the call surface
              // first is also the standard behaviour: show the call UI instantly,
              // connect underneath. Safe on failure — every accept failure path
              // calls rejectAndEnd() → endCallInternal(), so the call reaches
              // ENDED and CallRoute closes itself.
              if (callInfo) {
                setVideoEnabled(
                  callInfo.callType === "VIDEO" || callInfo.callType === "GROUP_VIDEO",
                );
                // navigate (NOT push): reuses the call screen when it's focused,
                // else pushes one fresh — never stacks a duplicate (push stacked 2–3
                // call screens on back-to-back calls). See handleAcceptCall.
                router.navigate({
                  pathname: "/call/[id]" as any,
                  params: {
                    id: callInfo.callId,
                    conversationId: callInfo.conversationId,
                    callId: callInfo.callId,
                    calleeId: callInfo.callerId,
                    callType: callInfo.callType,
                    isIncoming: "true",
                  },
                });
              }

              await manager.acceptCall(callId);
            } catch (error) {
              if (isOtherCallInTheWay(error)) {
                // An expected refusal, said to the user below.
                logger.info("call.accept_refused_other_call", { via: "native_surface" });
              } else {
                console.error(
                  "[GlobalCallOverlay] Failed to accept call from native surface:",
                  error,
                );
              }
              alertIfCallingUnavailable(error);
            }
          });

          // A hang-up, or the caller's cancel push for a call that rings here.
          // NOT a decline: the user's Decline of a call they never answered is
          // routed by the native service itself to declineFromNativeSurface
          // (CallManager) — from here it ended LOCALLY and told nobody, so the
          // caller rang out to NO_ANSWER. A replay at boot also fires
          // before this listener is attached, which is why it cannot live here.
          wire().on(callKeep, "callEnded", async ({ callId, reason, ringEnd }: NativeCallEnded) => {
            console.log(
              "[GlobalCallOverlay] Native surface: call ended:",
              callTag(callId),
              reason,
              ringEnd ? (ringEnd.own ? "ring_end_own" : "ring_end_caller") : "native",
            );
            // The native surface names its call: never end a different one
            // (a late cancel, or a native end for a call already replaced).
            // An escalated call is still the 1:1's on the native surface.
            const current = manager.getCurrentCall();
            if (!current || nativeCallIdOf(current) !== callId) {
              console.log(
                "[GlobalCallOverlay] Native end for another call ignored:",
                callTag(callId),
              );
              return;
            }
            try {
              // Who ended it decides what it is kept as: a ring ended from outside is answered
              // elsewhere or missed, never this user's hang-up.
              if (ringEnd) await manager.ringEndedFromPush(callId, ringEnd.own);
              else await manager.endedOnNativeSurface(callId);
            } catch (error) {
              console.error("[GlobalCallOverlay] Failed to end call from native surface:", error);
            }
          });

          // The system's call screen sets the call's mute, for the call it names: a Mute
          // while muted, or an Unmute while live, changes nothing.
          wire().on(callKeep, "callMuted", ({ callId, muted }: { callId: string; muted: boolean }) => {
            console.log("[GlobalCallOverlay] Native surface: mute set:", muted);
            manager.systemMuted(callId, muted);
          });

          // A mute the app made is shown on the system's call screen too.
          wire().on(manager, "call:local_mute", ({ call, muted }: { call: Call; muted: boolean }) => {
            callKeep.setMuted(nativeCallIdOf(call), muted);
          });
        } catch (error) {
          console.warn(
            "[GlobalCallOverlay] Failed to initialize CallKeep (call push handling degraded):",
            error,
          );
        }

        // (CallKeep failed to initialize: the check above was not reached.)
        if (!stillWanted()) {
          console.warn("[GlobalCallOverlay] init no longer wanted before wiring the manager");
          cutShort = true;
          return;
        }

        // Incoming-call audio (ringtone on Android, CallKit native UI on iOS) is
        // owned by CallAudioController via the RINGING state transition. The modal
        // derives visibility reactively from `isIncomingRinging(currentCall)`, so
        // no call:incoming side-effect handler is needed here.

        // Listen for call started and sync to zustand
        wire().on(manager, "call:started", async (call: Call) => {
          console.log("[GlobalCallOverlay] Call started:", callTag(call.callId));
          setCurrentCall(call);
          setCallState(call.state);

          // Sync mute state immediately for ALL calls
          // For 1:1 calls: mic should be ON by default (isLocalAudioMuted: false)
          // For group calls: participants join muted (isLocalAudioMuted: true)
          if (call.isLocalAudioMuted !== undefined) {
            setAudioMuted(call.isLocalAudioMuted);
            console.log(
              "[GlobalCallOverlay] Synced initial mute state:",
              call.isLocalAudioMuted,
              "isGroupCall:",
              call.isGroupCall,
            );
          }

          // A Space's host is its server row's host, which the call carries as
          // its caller — whoever started it, also when they rejoin.
          setIsCallHost(call.isGroupCall && call.callerId === userId);
          // Audio session + CallKit startCall are owned by CallAudioController
          // (driven off the CALLING state). Here we only mirror the default
          // speaker state into the UI store.
          const isVideoCall = call.callType === "VIDEO" || call.callType === "GROUP_VIDEO";
          setSpeakerOn(isVideoCall);
        });

        // Listen for call state changes and sync to zustand
        wire().on(
          manager,
          "call:state_changed",
          async ({ call, previousState }: { call: Call; previousState: CallState }) => {
            console.log("[GlobalCallOverlay] Call state changed:", previousState, "->", call.state);
            setCurrentCall(call);
            setCallState(call.state);

            // Audio session is owned by CallAudioController. On accept we only
            // mirror the default speaker state + mute state into the UI store.
            if (call.state === "CONNECTING" && previousState === "RINGING") {
              const isVideoCall = call.callType === "VIDEO" || call.callType === "GROUP_VIDEO";
              setSpeakerOn(isVideoCall);

              // Sync mute state for ALL calls when accepting
              // For 1:1 calls: mic ON (isLocalAudioMuted: false)
              // For group calls: mic OFF (isLocalAudioMuted: true)
              if (call.isLocalAudioMuted !== undefined) {
                setAudioMuted(call.isLocalAudioMuted);
                console.log(
                  "[GlobalCallOverlay] Synced mute state on CONNECTING:",
                  call.isLocalAudioMuted,
                );
              }
            }

            // Sync media state from CallManager to zustand
            // This handles video consent acceptance and other internal state changes
            if (call.isLocalVideoEnabled !== undefined) {
              setVideoEnabled(call.isLocalVideoEnabled);
              console.log("[GlobalCallOverlay] Synced video state:", call.isLocalVideoEnabled);
            }
            if (call.isLocalAudioMuted !== undefined) {
              setAudioMuted(call.isLocalAudioMuted);
              console.log("[GlobalCallOverlay] Synced audio state:", call.isLocalAudioMuted);
            }

            // Log when connected - timer should start
            if (call.state === "CONNECTED") {
              console.log("[GlobalCallOverlay] Call CONNECTED - timer should start now");

              // A call that starts muted (a group call, a Space) shows muted on the system's
              // call screen from the start.
              if (previousState !== "CONNECTED" && call.isLocalAudioMuted) {
                getCallKeepService().setMuted(nativeCallIdOf(call), true);
              }

              // Sync the local mute state from CallManager to zustand
              // This is important for group call participants who join muted by default
              if (call.isLocalAudioMuted !== undefined) {
                setAudioMuted(call.isLocalAudioMuted);
                console.log("[GlobalCallOverlay] Synced mute state:", call.isLocalAudioMuted);
              }

              // CallKit "connected" reporting is owned by CallAudioController
              // (driven off the CONNECTED state transition).
            }
          },
        );

        // Listen for local stream and sync to zustand
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        wire().on(manager, "call:local_stream", (stream: any) => {
          console.log("[GlobalCallOverlay] Local stream received");
          setLocalStream(stream);
        });

        // Listen for remote streams and sync to zustand
        // This is CRITICAL for audio to work!
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        wire().on(
          manager,
          "call:remote_stream",
          ({ userId: peerId, stream }: { userId: string; stream: any }) => {
            console.log("[GlobalCallOverlay] Remote stream received:", {
              peerId,
              streamId: stream?.id,
              audioTracks: stream?.getAudioTracks?.()?.length || 0,
              videoTracks: stream?.getVideoTracks?.()?.length || 0,
              videoTracksEnabled: stream?.getVideoTracks?.()?.map((t: any) => t.enabled) || [],
            });
            addRemoteStream(peerId, stream);
            // Truthful remote-video state: a LIVE remote video track is proof
            // the peer is sending video (covers the initial video call AND the
            // mid-call upgrade, where the new track arrives via renegotiation).
            // The store initializes false; media_state signals keep it synced
            // when the peer toggles the camera without track changes.
            if ((stream?.getVideoTracks?.()?.length ?? 0) > 0) {
              setRemoteVideoEnabled(true);
            }
            // Log the state after adding
            const currentStreams = useCallStore.getState().remoteStreams;
            console.log(
              "[GlobalCallOverlay] After addRemoteStream, remoteStreams size:",
              currentStreams.size,
              "keys:",
              Array.from(currentStreams.keys()),
            );
          },
        );

        // A person's stream went away (the device showing them left, or this
        // device reconnected) while they are still in the call: the dead
        // stream must not stay on screen until another arrives.
        wire().on(
          manager,
          "call:remote_stream_removed",
          ({ userId: goneUserId }: { userId: string }) => {
            removeRemoteStream(goneUserId);
          },
        );

        // Audio teardown (stop tones, play terminal busy/ended tone, release the
        // session, CallKit reportCallEnded) is owned by CallAudioController via
        // the call:ended event. No call:ending audio handler here.

        // Listen for call ended and sync to zustand
        wire().on(
          manager,
          "call:ended",
          async ({ call, reason }: { call: Call; reason: CallEndReason }) => {
            console.log("[GlobalCallOverlay] Call ended, reason:", reason);

            // Same stale-clobber guard as the delayed reset below: if a NEWER call
            // has already seated (back-to-back calls), this ended call's handler
            // must not drive the shared UI state — setting ENDED here would wipe the
            // new call's RINGING just like the delayed reset did. History bookkeeping
            // below still runs for the ended call; only the UI-state mutations skip.
            const liveCallId = useCallStore.getState().currentCall?.callId;
            const supersededByNewer = liveCallId && liveCallId !== call.callId;

            if (!supersededByNewer) {
              // IMPORTANT: Set callState to ENDED immediately
              // This is critical because CallManager.updateCallState() may not fire
              // if currentCall is already null when endCallInternal runs
              console.log("[GlobalCallOverlay] Setting callState to ENDED explicitly");
              // The ended screen shows the length the call recorded — the one
              // its history keeps and the server bills — not the timer's last
              // tick, up to a second behind.
              useCallStore
                .getState()
                .settleCallDuration(call.connectedAt ? (call.duration ?? 0) : 0);
              setCallState("ENDED" as CallState);
            } else {
              console.log(
                "[GlobalCallOverlay] call:ended for a superseded call — not touching live UI state",
                { ended: callTag(call.callId) },
              );
            }

            // Audio session release is owned by CallAudioController (call:ended).

            // Save the call to this device's history: every device the call was
            // on keeps its own row. Registered as end work:
            // an account teardown right after a hang-up waits for the write
            // (within the bound) before the infra shuts down under it.
            // A ring the caller's ring end stopped is kept as missed at once; only its notice
            // waits for the account's word that another device answered it (ringEndWord), held
            // by the history writer as a job of this stack, never by this write.
            const ringEndWord = manager.ringEndWord(call.callId);
            const historySaved = (async () => {
              try {
                const { saveCallToHistory } = await import("@/calling/services/CallHistoryService");
                await saveCallToHistory(call, userId!, { ringEndWord });
              } catch (historyErr) {
                console.warn("[GlobalCallOverlay] Failed to save call history:", historyErr);
              }
            })();
            manager.trackEndWork(historySaved);
            await historySaved;
            // Refresh call history list
            DeviceEventEmitter.emit("call:history_updated");

            // CallKit reportCallEnded (dismisses the native iOS call window) is
            // owned by CallAudioController via call:ended.

            // What the toast says: a Space left, a block named, or a plain end
            setEndedCallText(callEndedText(call.isGroupCall, reason));

            // Show toast notification
            setShowEndedToast(true);

            // Reset call state after a delay so CallRoute can navigate away first
            // (its close timeout is 1500ms < this 2000ms).
            //
            // GUARD (stale-timer race): a back-to-back incoming call can seat a NEW
            // RINGING call within these 2000ms. Without this check, THIS ended call's
            // timer fires and blindly resets the store → it wipes the new call's
            // RINGING state → "phone opens but no call screen" (proven on device:
            // call A ended, its reset timer fired 0.4s into call B's RINGING and
            // clobbered it). Only reset if the live call is still the one we ended
            // (or already gone) — never clobber a newer call.
            const endedCallId = call.callId;
            setTimeout(() => {
              const live = useCallStore.getState();
              if (live.currentCall && live.currentCall.callId !== endedCallId) {
                console.log("[GlobalCallOverlay] Skipping stale reset — a newer call is active", {
                  newer: callTag(live.currentCall.callId),
                  ended: callTag(endedCallId),
                });
                return;
              }
              console.log("[GlobalCallOverlay] Resetting call state to IDLE");
              resetCallState();
            }, 2000);
          },
        );

        // Listen for participant state changes (remote video/audio toggle)
        wire().on(
          manager,
          "call:participant_joined",
          ({ call, participant }: { call: Call; participant: any }) => {
            console.log("[GlobalCallOverlay] Participant joined/updated:", participant.userId, {
              isVideoEnabled: participant.isVideoEnabled,
              isAudioMuted: participant.isAudioMuted,
              displayName: participant.displayName,
              avatarUrl: participant.avatarUrl,
            });
            // Update remote participant media state in zustand (1:1)
            setRemoteVideoEnabled(participant.isVideoEnabled);
            setRemoteAudioMuted(participant.isAudioMuted);

            // Update group participants store (group calls)
            // IMPORTANT: Don't add host or self to groupParticipants
            // - Host is counted separately in AdminCallScreen (+1 in participant count badge)
            // - Self shouldn't see themselves in the participant list
            if (call.isGroupCall) {
              const isHost = participant.userId === call.callerId;
              const isSelf = participant.userId === userId;

              // Update host video state for instant UI response when host toggles camera
              if (isHost && participant.isVideoEnabled !== undefined) {
                console.log(
                  "[GlobalCallOverlay] Host video state changed:",
                  participant.isVideoEnabled,
                );
                setHostVideoEnabled(participant.isVideoEnabled);
              }

              if (!isHost && !isSelf) {
                // Check for duplicate by displayName to prevent entries from different sources
                // (SFU and signaling might use different IDs for the same user)
                const groupParticipants = useCallStore.getState().groupParticipants;
                const existingByName = Array.from(groupParticipants.values()).find(
                  p => p.displayName === participant.displayName && p.userId !== participant.userId,
                );

                // SignalingHandler.handleParticipantJoin already resolved the
                // full profile (avatarUrl + avatarEncryptionKey + isUserAvatar)
                // via CallManager.resolveUserProfile — no UI-side N+1 lookup.
                if (existingByName) {
                  // Dedupe: drop the entry indexed by stale userId, add fresh
                  // entry under the canonical participant.userId.
                  console.log(
                    `[GlobalCallOverlay] Replacing existing participant by displayName: ${participant.displayName}`,
                  );
                  removeGroupParticipant(existingByName.userId);
                }
                addGroupParticipant(participant.userId, {
                  userId: participant.userId,
                  displayName: participant.displayName || "Unknown",
                  avatarUrl: participant.avatarUrl,
                  isAudioMuted: participant.isAudioMuted,
                  isVideoEnabled: participant.isVideoEnabled,
                  encryptionKey: participant.avatarEncryptionKey,
                  isUserAvatar: participant.isUserAvatar,
                });
              }

              // A newcomer starts with everyone muted and camera off (nobody
              // tells it otherwise), so a device whose microphone or camera is
              // open says so again, and the host always does. Once per arrival:
              // this event also fires for every media-state frame, and
              // answering those made two devices with open microphones answer
              // each other without end.
              const currentCall = manager.getCurrentCall();
              const isLocalHost = call.callerId === userId;
              const arrival = `${call.callId}:${participant.userId}`;
              if (
                !isSelf &&
                currentCall &&
                call.state === "CONNECTED" &&
                !mediaStateSentRef.current.has(arrival) &&
                (isLocalHost || !currentCall.isLocalAudioMuted || currentCall.isLocalVideoEnabled)
              ) {
                mediaStateSentRef.current.add(arrival);
                sendBestEffort(
                  "media_state",
                  manager.getSignaling()?.sendMediaState({
                    callId: call.callId,
                    conversationId: call.conversationId,
                    userId: userId,
                    isVideoEnabled: currentCall.isLocalVideoEnabled,
                    isAudioMuted: currentCall.isLocalAudioMuted,
                    timestamp: Date.now(),
                  }),
                );
              }
            }
          },
        );

        // Listen for participant left (group calls)
        wire().on(
          manager,
          "call:participant_left",
          ({ call, userId: leftUserId }: { call: Call; userId: string }) => {
            removeRemoteStream(leftUserId);
            // Back later, they are a newcomer again.
            mediaStateSentRef.current.delete(`${call.callId}:${leftUserId}`);
            if (call.isGroupCall) {
              removeGroupParticipant(leftUserId);
              // Their place on the stage is the server's and leaves with
              // their seat; only this device's consent record is local.
              useCallStore.getState().clearVideoConsent(leftUserId);
            }
          },
        );

        // The call's tiles: a snapshot of its people and of the add this phone is running, at
        // every change of either, so the grid re-renders (the call's own map is mutated in
        // place) and a 1:1 call being added to is a grid from the tap (`callTilesOf`).
        const syncTiles = (payload?: { call?: Call | null } | null) =>
          syncCallTiles(manager, userId!, payload);
        syncTiles();
        for (const event of CALL_TILE_EVENTS) wire().on(manager, event, syncTiles);

        // Listen for video consent request (participant receives this from host)
        wire().on(manager, "call:video_consent_request", (payload: any) => {
          console.log("[GlobalCallOverlay] Video consent request from host");
          // The host's name, from the call's participants (the Space's host).
          const live = manager.getCurrentCall();
          const hostName =
            (live && live.participants.get(live.callerId)?.displayName) || "The host";

          // Also set pending consent in store
          useCallStore.getState().setPendingVideoConsent(true);

          // Use Alert for the consent prompt (works reliably in all contexts)
          showAlert(
            "Enable Camera?",
            `${hostName} wants to enable your camera.\nDo you want to turn on your camera now?`,
            [
              {
                text: "Not now",
                style: "cancel",
                onPress: async () => {
                  try {
                    const mgr = getCallManager();
                    await mgr.respondToVideoConsent(false);
                    useCallStore.getState().setPendingVideoConsent(false);
                  } catch (err) {
                    console.error("[GlobalCallOverlay] Failed to decline video consent:", err);
                  }
                },
              },
              {
                text: "Enable Camera",
                onPress: async () => {
                  try {
                    const mgr = getCallManager();
                    const result = await mgr.respondToVideoConsent(true);
                    useCallStore.getState().setPendingVideoConsent(false);
                    // A moderator turned the camera off after this request was
                    // sent: it stays off, and the person is told why. (A call
                    // that is gone has nothing to say.)
                    if (result === "held") {
                      showAlert(
                        "Camera is off",
                        "A moderator turned your camera off. Only they can turn it back on.",
                      );
                    }
                  } catch (err) {
                    console.error("[GlobalCallOverlay] Failed to accept video consent:", err);
                  }
                },
              },
            ],
          );
        });

        // Listen for video consent response completion
        wire().on(manager, "call:video_consent_responded", (payload: { result: string }) => {
          console.log("[GlobalCallOverlay] Video consent responded:", payload.result);
          useCallStore.getState().setPendingVideoConsent(false);
        });

        // Listen for video consent response from participant (host receives this)
        wire().on(
          manager,
          "call:video_consent_response",
          async (payload: { userId: string; answer: VideoConsentAnswer }) => {
            console.log(
              "[GlobalCallOverlay] Video consent response from participant:",
              payload.userId,
              payload.answer,
            );
            // Update consent state in store
            useCallStore.getState().setVideoConsentAnswer(payload.userId, payload.answer);
            // Said yes, could not: not a refusal, and the host is told which.
            if (payload.answer === "held") {
              const who = await manager.resolveUserProfile(payload.userId);
              showAlert(
                "Camera is off",
                `${who.displayName || "They"} can't turn their camera on: a moderator turned it off. Allow it first.`,
              );
            }
          },
        );

        // Listen for host media state changes (for instant UI response when host toggles camera)
        // This is a direct event from signaling, more reliable than parsing participant_joined
        wire().on(
          manager,
          "call:host_media_changed",
          (payload: { hostId: string; isVideoEnabled?: boolean; isAudioMuted?: boolean }) => {
            console.log("[GlobalCallOverlay] Host media changed:", payload);
            if (payload.isVideoEnabled !== undefined) {
              setHostVideoEnabled(payload.isVideoEnabled);
            }
          },
        );

        // Listen for participant speaking state (voice activity detection)
        wire().on(
          manager,
          "call:participant_speaking",
          (payload: { userId: string; isSpeaking: boolean; audioLevel: number }) => {
            useCallStore.getState().setSpeakingState(payload.userId, payload.isSpeaking);
          },
        );

        // A moderator muted, unmuted, turned the camera off or on, or removed
        // this user in the Space: say who.
        wire().on(
          manager,
          "call:space_notice",
          async (notice: {
            kind: "muted" | "unmuted" | "camera_off" | "camera_freed" | "removed" | "unstaged";
            spaceId: string;
            byUserId: string | null;
          }) => {
            const by = notice.byUserId ? await manager.resolveUserProfile(notice.byUserId) : null;
            const name = by?.displayName || "A moderator";
            if (notice.kind === "muted") {
              setAudioMuted(true);
              showAlert("You were muted", `${name} muted your microphone.`);
            } else if (notice.kind === "unmuted") {
              showAlert("Mute lifted", `${name} lifted your mute.`);
            } else if (notice.kind === "camera_off") {
              setVideoEnabled(false);
              showAlert(
                "Your camera was turned off",
                `${name} turned your camera off. Only they can turn it back on.`,
              );
            } else if (notice.kind === "camera_freed") {
              showAlert("Camera allowed", `${name} lifted the hold on your camera.`);
            } else if (notice.kind === "unstaged") {
              setAudioMuted(true);
              setVideoEnabled(false);
              showAlert("Off the stage", `${name} moved you off the stage.`);
            } else {
              showAlert("Removed from the Space", `${name} removed you from this Space.`);
            }
          },
        );

        // Listen for errors
        wire().on(manager, "call:error", ({ call, error }: { call: Call | null; error: Error }) => {
          // A Space not started or joined because another call holds the microphone and could
          // not be put on hold (Android). Once per call.
          if (isOtherCallInTheWay(error)) {
            if (call && lastErrorAlertCallIdRef.current === call.callId) return;
            if (call) lastErrorAlertCallIdRef.current = call.callId;
            console.log("[GlobalCallOverlay] Call not connected: another call is in progress");
            showAlert("Space", "End your other call to call.");
            return;
          }
          // No signed-in session to show the SFU: not a network failure, and
          // "try again" would not fix it.
          // Once per call: the SFU's own "error" and the join's rethrow both
          // reach here for the same failure.
          if (
            error instanceof SfuAuthRequiredError ||
            error instanceof SfuIdentityError ||
            error instanceof SpaceCallError
          ) {
            if (call && lastErrorAlertCallIdRef.current === call.callId) return;
            if (call) lastErrorAlertCallIdRef.current = call.callId;
            if (error instanceof SfuAuthRequiredError || error instanceof SfuIdentityError) {
              // No session, or one that names another account: signing in
              // again mints one for this account.
              console.log("[GlobalCallOverlay] Space not joined:", error.name);
              showAlert("Space", error.message);
            } else {
              // A Space the server refused or that failed: its reason, in plain words.
              console.log("[GlobalCallOverlay] Space not joined:", error.friendly.code);
              showAlert("Space", formatUserError(error.friendly));
            }
            return;
          }
          // CALL_DECLINED_BY_RECIPIENT / CALL_BLOCKED_BY_CALLER / TIER_GATE /
          // media-permission-denied are EXPECTED outcomes shown to the user via
          // the Alerts below — log at info, not error, so they don't read as
          // crashes. Real failures stay loud.
          const ec = error as Error & { code?: string; reason?: string };
          if (
            isCalleeDeclined(ec.code) ||
            isCallNotPlaceable(ec.code) ||
            ec.code === "CALL_BLOCKED_BY_CALLER" ||
            ec.code === "RING_BUDGET_SPENT" ||
            ec.code === "TIER_GATE" ||
            ec.reason === "media_permission_denied"
          ) {
            console.log("[GlobalCallOverlay] Call not connected:", error.message);
          } else {
            console.error("[GlobalCallOverlay] Call error:", error.message);
          }
          // Surface a user-visible "Couldn't connect" ONLY for outgoing call-SETUP
          // failures. Bug B moved TURN/WebRTC/signaling off the awaited path of
          // initiateCall (optimistic CALLING paint), so these failures no longer
          // throw to the initiating screen — without this Alert they'd be silent
          // (no-fallback violation). Mid-call errors (e.g. SFU while CONNECTED)
          // are handled by their own teardown and must NOT show this Alert.
          const errx = error as Error & { reason?: string; media?: string };
          // Mic/camera permission denied — actionable: offer to open Settings,
          // not a dead-end "couldn't connect". Shown for ANY pre-connected
          // state: CALLING/CONNECTING (outgoing setup) AND RINGING (the
          // accept-side gate runs before the CONNECTING transition).
          // The per-callId latch dedups multi-emit SETUP failures; a
          // permission denial during a CONNECTED call is a fresh user action
          // (camera-upgrade tap) each time and must alert every time.
          if (
            errx.reason === "media_permission_denied" &&
            !!call &&
            (call.state === CallState.CONNECTED || lastErrorAlertCallIdRef.current !== call.callId)
          ) {
            if (call.state !== CallState.CONNECTED) {
              lastErrorAlertCallIdRef.current = call.callId;
            }
            explainDenied(errx.media === "camera" ? "camera" : "microphone");
            return;
          }
          const inSetup =
            !!call && (call.state === CallState.CALLING || call.state === CallState.CONNECTING);
          if (inSetup && lastErrorAlertCallIdRef.current !== call.callId) {
            lastErrorAlertCallIdRef.current = call.callId;
            const reason = errx.reason;
            // Refusals of the ring (its deposit through the callee's door, or the
            // checks before it) carry a .code — branch the non-transient ones so the
            // user gets the truth instead of "try again in a moment" (a block
            // never fixes itself by retrying).
            const rpcCode = (error as Error & { code?: string }).code;
            // Nobody rung for the person's ring budget: a limit with its wait.
            if (alertRingLimited(error)) return;
            // This device's TURN budget for the day is spent (decision D6): a limit, said as one,
            // never "try again in a moment" and never a call on any other ICE.
            if (error instanceof TurnUnavailableError && error.reason === "turn_budget_spent") {
              const text = turnFailureText(error.reason);
              showAlert(text.title, text.body);
              return;
            }
            if (rpcCode === "CALL_BLOCKED_BY_CALLER") {
              // The server holds a block of the callee by this account that
              // this device no longer shows (its own check runs before the call
              // exists, P2PCallHandler): a block stops calls both ways (3290).
              showAlert("Can't call", "You blocked this user. Unblock them to call.");
              return;
            }
            // Nothing was sent: no ring key from this person, no open
            // door into their mailboxes, or no device of theirs could be rung.
            if (isCallNotPlaceable(rpcCode)) {
              showAlert("Can't call right now", "Try again in a little while.");
              return;
            }
            if (isCalleeDeclined(rpcCode)) {
              // The callee isn't accepting calls (its "don't accept calls" or its
              // call block of this caller — the door answers the SAME opaque code
              // either way, so the caller never learns which).
              showAlert("Can't call", "This user isn't accepting calls.");
              return;
            }
            // A persistent operator/validation failure (endpoint down, namespace
            // misconfigured, forbidden, invalid) is genuinely terminal — retrying
            // never fixes it, so alert NOW. Everything else is a transient setup
            // error: while the call is still CALLING/CONNECTING a live path to
            // CONNECTED may remain, so DEFER it — the teardown effect
            // shows "Couldn't connect" only if the call actually gives up.
            const terminal =
              reason === "endpoint_unavailable" ||
              reason === "namespace_not_configured" ||
              rpcCode === "AUTH_FORBIDDEN" ||
              rpcCode === "VALIDATION_FAILED";
            if (terminal) {
              showAlert(
                "Couldn't connect",
                "Calling isn't available right now. Please try again later.",
              );
            } else {
              pendingConnectErrorRef.current = {
                callId: call.callId,
                message: "We couldn't start your call. Please try again in a moment.",
              };
            }
          }
        });

        // A call the manager seated while no screen listened is drawn now. Swiping the app
        // away on Android ends its React tree, not its JS: a ring then seats the call in the
        // live manager (IDLE → RINGING) with nobody mirroring it into the store, and the screen
        // that mounts again found "no call": the incoming-call screen never showed and the
        // App Lock covered the app. The manager is the truth for
        // its own call; the store follows it from here on through the listeners above.
        const seatedCall = manager.isInCall() ? manager.getCurrentCall() : null;
        if (seatedCall && useCallStore.getState().currentCall?.callId !== seatedCall.callId) {
          logger.info("call.store_adopted_live_call", {
            callId: seatedCall.callId,
            state: seatedCall.state,
          });
          setCurrentCall(seatedCall);
          setCallState(seatedCall.state);
        }

        // LAST step, after EVERY callKeep + manager listener above is wired:
        // replay the cold-start notification action (Android: persisted
        // Accept/open from the incoming-call notification; its Declines are
        // the native ledger's, replayed after it). It seats
        // the call and emits callAnswered SYNCHRONOUSLY — flushing any
        // earlier would fire those emits into zero listeners (lost accept,
        // call seated with no UI).
        //
        // The whole of it on the first init of the process (the real cold start). A later
        // init within a live JS runtime replays only an action for the call this account's
        // live manager holds now: Android ends the React tree, not the JS, of a swiped app, so
        // the heads-up's Accept was persisted while no listener lived (accepted twice).
        // Anything else is an account switch's leftover and is drained,
        // never replayed, or it seats a phantom call on the new account.
        try {
          if (!didReplayColdStartCallActions) {
            didReplayColdStartCallActions = true;
            await getCallKeepService().flushPendingCallActions();
          } else if (seatedCall) {
            await getCallKeepService().flushPendingCallActionFor(nativeCallIdOf(seatedCall));
          } else {
            await getCallKeepService().discardPendingCallActions();
          }
        } catch (error) {
          console.error("[GlobalCallOverlay] flushPendingCallActions failed:", error);
        }
        // The replay is over, whatever it did (seated, refused, stale, dropped, nothing to
        // replay): the launch is settled in `finally`, asked of the manager AFTER the replay.
      } catch (error) {
        if (error instanceof CallManagerUnseatedError) {
          // The account was torn down (or switched) while the manager was
          // subscribing: not a failure of the init. Nothing of this run is wired
          // to the dead manager, and the next account's init starts its own.
          console.warn("[GlobalCallOverlay] CallManager init cut short by an account teardown");
          cutShort = true;
        } else {
          console.error("[GlobalCallOverlay] Failed to initialize CallManager:", error);
        }
      } finally {
        // Every exit settles the launch it read: a launch of the app for a ringing call no
        // longer holds the App Lock. A call seated now keeps the lock down by its own surface and
        // the launch's keyguard grant passes to it; nothing seated (a failed or cut-short init
        // seated nothing through this run), and the grant ends with it (CallLaunch.kt). Native
        // ends it at the ring's window regardless, so no exit can leave it held past the ring.
        if (launchToSettle !== null) {
          await getCallKeepService()
            .settleCallLaunch(launchToSettle, initManager?.isInCall() ?? false)
            .catch(error => {
              logger.error("call.launch_settle_failed", { error: String(error) });
            });
        }
        // A run for this account was refused while this one was in flight (it
        // signed out and in, or its serving flickered): the effect will not ask
        // again by itself, so a cut-short init starts it. A cut with nothing
        // wanted behind it is the account's teardown or a switch.
        const rerunWanted = initGate.end(userId);
        if (cutShort && shouldRetryCutShortInit(userId, { ...servingNow.current, rerunWanted })) {
          setInitRetry(n => n + 1);
        }
      }
    };

    // `deviceServing` holds only once this user's infra is promoted AND live,
    // so the synchronous `getLocalFirstInfra()` inside init() cannot throw.
    void init();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Only re-init when the live account changes; profile is optional for display name
  }, [userId, deviceServing, initRetry]);

  // Update CallManager config when profile loads/changes
  // This ensures displayName and avatarUrl are available for signaling
  useEffect(() => {
    if (!currentUserProfile) return;

    try {
      const manager = getCallManager();
      manager.updateUserConfig({
        displayName: currentUserProfile.display_name || currentUserProfile.username,
        avatarUrl: currentUserProfile.profile_picture_url,
      });
    } catch {
      // CallManager not initialized yet, will get config from next init
    }
  }, [currentUserProfile]);

  // Call ended toast
  const [showEndedToast, setShowEndedToast] = useState(false);
  const [endedCallText, setEndedCallText] = useState("Call Ended");

  const toastSlideY = useSharedValue(-60);
  const toastOpacity = useSharedValue(0);
  const endedToastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Animation values
  const pulseScale = useSharedValue(1);
  const slideY = useSharedValue(-100);

  // Drag position for mini player
  const translateX = useSharedValue(0);
  const translateY = useSharedValue(MINI_PLAYER_VERTICAL_PADDING);
  const startX = useSharedValue(0);
  const startY = useSharedValue(0);

  // Calculate max Y position for drag bounds (stored in shared value for worklet access)
  const maxDragY = useSharedValue(
    SCREEN_HEIGHT - insets.top - MINI_PLAYER_HEIGHT - insets.bottom - MINI_PLAYER_VERTICAL_PADDING,
  );

  // Update maxDragY when insets change
  useEffect(() => {
    maxDragY.value =
      SCREEN_HEIGHT -
      insets.top -
      MINI_PLAYER_HEIGHT -
      insets.bottom -
      MINI_PLAYER_VERTICAL_PADDING;
  }, [insets.top, insets.bottom, maxDragY]);

  // Pan gesture for smooth dragging (runs on UI thread)
  const panGesture = Gesture.Pan()
    .onStart(() => {
      "worklet";
      startX.value = translateX.value;
      startY.value = translateY.value;
    })
    .onUpdate(event => {
      "worklet";
      translateX.value = startX.value + event.translationX;
      translateY.value = startY.value + event.translationY;
    })
    .onEnd(() => {
      "worklet";
      // Clamp Y within screen bounds with padding from top and bottom
      const minY = MINI_PLAYER_VERTICAL_PADDING;

      if (translateY.value < minY) {
        translateY.value = withSpring(minY, { damping: 20, stiffness: 200 });
      } else if (translateY.value > maxDragY.value) {
        translateY.value = withSpring(maxDragY.value, { damping: 20, stiffness: 200 });
      }
      // Snap X back to center
      translateX.value = withSpring(0, { damping: 20, stiffness: 200 });
    });

  // Show/hide mini player animation
  useEffect(() => {
    if (!shouldShowMiniPlayer) {
      // Reset drag position when hiding
      translateX.value = 0;
      translateY.value = MINI_PLAYER_VERTICAL_PADDING;
    }

    slideY.value = withTiming(shouldShowMiniPlayer ? 0 : -100, { duration: 300 });
  }, [shouldShowMiniPlayer, slideY, translateX, translateY]);

  // Incoming call pulse animation
  useEffect(() => {
    if (isIncoming) {
      pulseScale.value = withRepeat(
        withTiming(1.1, { duration: 800, easing: Easing.inOut(Easing.ease) }),
        -1,
        true,
      );
    } else {
      pulseScale.value = withTiming(1, { duration: 200 });
    }
  }, [isIncoming, pulseScale]);

  // Animated styles
  const miniPlayerStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: translateX.value }, { translateY: slideY.value + translateY.value }],
  }));

  const pulseStyle = useAnimatedStyle(() => ({
    transform: [{ scale: pulseScale.value }],
  }));

  // Toast animation
  useEffect(() => {
    if (showEndedToast) {
      toastOpacity.value = withTiming(1, { duration: 250 });
      toastSlideY.value = withSpring(0, { damping: 18, stiffness: 200 });

      endedToastTimer.current = setTimeout(() => {
        toastOpacity.value = withTiming(0, { duration: 300 });
        toastSlideY.value = withTiming(-60, { duration: 300 });
        setTimeout(() => setShowEndedToast(false), 350);
      }, 2500);
    }
    return () => {
      if (endedToastTimer.current) {
        clearTimeout(endedToastTimer.current);
        endedToastTimer.current = null;
      }
    };
  }, [showEndedToast, toastOpacity, toastSlideY]);

  const toastStyle = useAnimatedStyle(() => ({
    opacity: toastOpacity.value,
    transform: [{ translateY: toastSlideY.value }],
  }));

  // Handle mini player tap - expand to full call screen (expandCall.ts: it also holds the
  // over-keyguard grant again, the counterpart of the release at minimise above).
  const handleExpandCall = useCallback(() => {
    if (currentCall) expandCall(currentCall, { setMinimized, router });
  }, [currentCall, setMinimized, router]);

  // Handle accept incoming call. Reads from currentCall (RINGING state) —
  // CallManager.acceptCall transitions state to CONNECTING which naturally
  // hides the incoming modal (isIncomingRinging returns false).
  const handleAcceptCall = useCallback(async () => {
    if (!currentCall || !isIncomingRinging(currentCall)) return;
    // Guard against duplicate accept calls (e.g., double-tap)
    if (acceptingCallRef.current) return;
    acceptingCallRef.current = true;

    try {
      // Ringtone is stopped by CallAudioController when state leaves RINGING
      // (accept → CONNECTING) — no manual stop here.

      // Snapshot before state transition so the navigation params reflect
      // the pre-accept call identity even if currentCall mutates.
      const callInfo = {
        callId: currentCall.callId,
        conversationId: currentCall.conversationId,
        callerId: currentCall.callerId,
        callType: currentCall.callType,
      };

      // Pre-set video enabled state BEFORE accepting call. Fixes Android
      // race where CallScreen renders before state is synced.
      const isVideoCall = callInfo.callType === "VIDEO" || callInfo.callType === "GROUP_VIDEO";
      setVideoEnabled(isVideoCall);

      // Navigate BEFORE the accept, not after — acceptCall runs the
      // media-permission gate (possibly an unbounded OS dialog) and the TURN
      // preflight before reaching CONNECTING, so awaiting it first left the app
      // on screen for seconds until the call surface slid up. Safe on failure:
      // every accept failure path calls rejectAndEnd() → endCallInternal(), so
      // the call reaches ENDED and CallRoute closes itself. Mirrors the
      // native-surface answer path in the callAnswered handler above.
      //
      // navigate (NOT push): when a /call/[id] screen is already the focused route
      // (mini-player / mid-close window) navigate REUSES it by route name (params
      // updated in place); otherwise it pushes one fresh. Either way it NEVER stacks
      // a duplicate — unlike push, which always stacked and produced 2–3 call screens
      // on back-to-back calls (each needing a separate close). This also retires the
      // old "unique callId param to defeat the guarded-router dedupe" hack (that hack
      // was what caused the stacking); callId stays in params for the screen to read
      // but no longer drives navigation. The screen derives identity currentCall-first
      // (params are a cold-boot fallback), so a reused screen renders the live call.
      router.navigate({
        pathname: "/call/[id]" as any,
        params: {
          // The route's key is the CALL: a ring over doors names no
          // conversation, and an empty segment made the route "/call", which is
          // no screen. The conversation, when there is one, rides as its own param.
          id: callInfo.callId,
          conversationId: callInfo.conversationId,
          callId: callInfo.callId,
          calleeId: callInfo.callerId,
          callType: callInfo.callType,
          isIncoming: "true",
        },
      });

      const manager = getCallManager();
      await manager.acceptCall(callInfo.callId);
    } catch (error) {
      if (isOtherCallInTheWay(error)) {
        // An expected refusal, said to the user below.
        logger.info("call.accept_refused_other_call", { via: "in_app" });
      } else {
        console.error("[GlobalCallOverlay] Failed to accept call:", error);
      }
      alertIfCallingUnavailable(error);
    } finally {
      acceptingCallRef.current = false;
    }
  }, [currentCall, setVideoEnabled, router]);

  // Handle decline incoming call. rejectCall transitions state to ENDED
  // which naturally hides the modal.
  const handleDeclineCall = useCallback(async () => {
    if (!currentCall || !isIncomingRinging(currentCall)) return;

    try {
      // Ringtone stopped by CallAudioController when state leaves RINGING
      // (decline → ENDED).
      const manager = getCallManager();
      await manager.rejectCall(currentCall.callId);
    } catch (error) {
      console.error("[GlobalCallOverlay] Failed to decline call:", error);
    }
  }, [currentCall]);

  // Handle end call from mini player
  const handleEndCall = useCallback(async () => {
    try {
      const manager = getCallManager();
      await manager.endCall();
    } catch (error) {
      console.error("[GlobalCallOverlay] Failed to end call:", error);
    }
  }, []);

  // Get status text for mini player
  const getStatusText = (): string => {
    switch (callState) {
      case "CALLING":
        return "Calling...";
      case "CONNECTING":
        return "Connecting...";
      case "CONNECTED":
        return duration;
      case "RECONNECTING":
        return "Reconnecting...";
      case "ON_HOLD":
        return "On Hold";
      default:
        return "";
    }
  };

  // Render mini player for active calls
  // On iOS: Uses Portal + FullWindowOverlay to render in a separate native UIWindow
  // On Android: Uses Portal with high elevation to render above other content
  // This ensures the mini player appears above all content without blocking
  // touches on the main app window
  const renderMiniPlayer = () => {
    // Only render mini player when it should actually be visible
    // This prevents touch blocking when the mini player is "hidden" via animation.
    //
    // `!currentCall` is a type narrow for the body below, not a second gate:
    // selectShouldShowMiniPlayer already requires a current call, so this can
    // never change the decision — only tell the compiler about it.
    if (!shouldShowMiniPlayer || !currentCall) {
      return null;
    }

    const miniPlayerInner = (
      <TouchableOpacity
        style={styles.miniPlayerContent}
        onPress={handleExpandCall}
        activeOpacity={0.8}
      >
        {/* Call indicator */}
        <View style={styles.miniPlayerLeft}>
          <View
            style={[
              styles.callIndicator,
              callState === "CONNECTED" && styles.callIndicatorConnected,
            ]}
          />
          <View>
            <Text style={styles.miniPlayerTitle}>
              {currentCall.callType === "GROUP_VIDEO"
                ? "Space"
                : currentCall.callType === "GROUP_AUDIO"
                  ? "Space"
                  : currentCall.callType === "VIDEO"
                    ? "Video Call"
                    : "Voice Call"}
            </Text>
            <Text style={styles.miniPlayerStatus}>{getStatusText()}</Text>
          </View>
        </View>

        {/* Actions */}
        <View style={styles.miniPlayerActions}>
          <TouchableOpacity style={styles.miniPlayerButton} onPress={handleExpandCall}>
            <IconSymbol name="chevron.up" size={18} color="#FFFFFF" />
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.miniPlayerButton, styles.miniPlayerEndButton]}
            onPress={handleEndCall}
          >
            <IconSymbol name="phone.down.fill" size={18} color="#FFFFFF" />
          </TouchableOpacity>
        </View>
      </TouchableOpacity>
    );

    return (
      <OverlayContainer style={styles.miniPlayerOverlay}>
        <GestureDetector gesture={panGesture}>
          <Animated.View style={[styles.miniPlayerContainer, { top: insets.top }, miniPlayerStyle]}>
            {hasGlassSupport ? (
              // iOS 26 Liquid Glass — match the rest of the app (regular, dark tint).
              <GlassView style={styles.miniPlayerBlur} glassEffectStyle="regular" tintColor="dark">
                {miniPlayerInner}
              </GlassView>
            ) : (
              <BlurView intensity={90} tint="dark" style={styles.miniPlayerBlur}>
                {miniPlayerInner}
              </BlurView>
            )}
          </Animated.View>
        </GestureDetector>
      </OverlayContainer>
    );
  };

  // Render incoming call modal. Visibility + content derive from
  // currentCall (RINGING state) — single source of truth, no parallel
  // IncomingCallInfo lookup.
  const renderIncomingCallModal = () => {
    if (!currentCall || !isIncomingRinging(currentCall)) return null;
    // iOS presents incoming calls through the native CallKit UI (the sole audio
    // owner). The in-app modal is Android-only; rendering it on iOS would be a
    // second, conflicting incoming UI.
    if (Platform.OS === "ios") return null;
    if (
      !ringModalMayShow({
        os: Platform.OS,
        callId: currentCall.callId,
        decision: screenshotDecision,
        capture: captureState,
        noActivity: keyguardLocked || !appActive,
        waitedMs:
          ringWait?.callId !== currentCall.callId
            ? 0
            : ringWait.over
              ? RING_BLOCK_WAIT_MS
              : Date.now() - ringWait.since,
      })
    ) {
      return null;
    }
    const caller = getCaller(currentCall);
    const callerName = caller?.displayName || "Unknown";
    const isVideoIncoming =
      currentCall.callType === "VIDEO" || currentCall.callType === "GROUP_VIDEO";

    return (
      <Modal visible={true} transparent animationType="slide" statusBarTranslucent>
        <View style={styles.incomingModalContainer}>
          <BlurView intensity={100} tint="dark" style={styles.incomingModalBlur}>
            <View style={styles.incomingContent}>
              {/* Caller avatar */}
              <Animated.View style={[styles.incomingAvatarContainer, pulseStyle]}>
                <UserAvatar
                  displayName={callerName}
                  avatarUrl={caller?.avatarUrl}
                  userId={currentCall.callerId}
                  size="xlarge"
                  encryptionKey={callerAvatarSettings.encryptionKey}
                  isUserAvatar={callerAvatarSettings.isUserAvatar}
                />
              </Animated.View>

              {/* Caller info */}
              <Text style={styles.incomingName} numberOfLines={1} ellipsizeMode="tail">
                {currentCall.mesh ? `${callerName} is calling you` : callerName}
              </Text>
              <Text style={styles.incomingType}>
                {currentCall.mesh
                  ? (meshRingWith(currentCall, "Someone") ??
                    (isVideoIncoming ? "Video Call" : "Voice Call"))
                  : currentCall.callType === "GROUP_VIDEO"
                    ? "Space"
                    : currentCall.callType === "GROUP_AUDIO"
                      ? "Space"
                      : isVideoIncoming
                        ? "Video Call"
                        : "Voice Call"}
              </Text>
              {/* The block this call needs did not turn on: said before it is answered. */}
              {(() => {
                const notice = blockFailedNotice(
                  currentCall.callId,
                  screenshotDecision,
                  captureState,
                );
                return notice ? <Text style={styles.incomingType}>{notice}</Text> : null;
              })()}

              {/* Action buttons */}
              <View style={styles.incomingActions}>
                <View style={styles.incomingButtonWrapper}>
                  <TouchableOpacity
                    style={styles.declineButton}
                    onPress={handleDeclineCall}
                    activeOpacity={0.7}
                  >
                    <IconSymbol name="phone.down.fill" size={36} color="#FFFFFF" />
                  </TouchableOpacity>
                  <Text style={styles.incomingButtonText}>Decline</Text>
                </View>

                <View style={styles.incomingButtonWrapper}>
                  <TouchableOpacity
                    style={styles.acceptButton}
                    onPress={handleAcceptCall}
                    activeOpacity={0.7}
                  >
                    <IconSymbol
                      name={isVideoIncoming ? "video.fill" : "phone.fill"}
                      size={36}
                      color="#FFFFFF"
                    />
                  </TouchableOpacity>
                  <Text style={styles.incomingButtonText}>Accept</Text>
                </View>
              </View>
            </View>
          </BlurView>
        </View>
      </Modal>
    );
  };

  // Render call ended toast notification
  const renderCallEndedToast = () => {
    if (!showEndedToast) return null;

    return (
      <PlainOverlayContainer style={styles.toastOverlay}>
        <Animated.View
          style={[styles.toastContainer, { top: insets.top + 12 }, toastStyle]}
          pointerEvents="none"
        >
          <BlurView intensity={80} tint="dark" style={styles.toastBlur}>
            <View style={styles.toastIconContainer}>
              <IconSymbol name="phone.down.fill" size={16} color="#FF3B30" />
            </View>
            <Text style={styles.toastText}>{endedCallText}</Text>
          </BlurView>
        </Animated.View>
      </PlainOverlayContainer>
    );
  };

  // Return mini player, modal, and toast
  return (
    <>
      {renderMiniPlayer()}
      {renderIncomingCallModal()}
      {renderCallEndedToast()}
    </>
  );
}

// =============================================================================
// Styles
// =============================================================================

const styles = StyleSheet.create({
  // Mini player styles
  miniPlayerOverlay: {
    // Fill the entire overlay but let touches pass through
    // Only the mini player bar itself will capture touches
    ...StyleSheet.absoluteFill,
  },
  miniPlayerContainer: {
    position: "absolute",
    left: 8,
    right: 8,
    zIndex: 1000,
    elevation: 10,
    backgroundColor: "transparent",
  },
  miniPlayerBlur: {
    borderRadius: 16,
    overflow: "hidden",
    // Android's BlurView is weak/unreliable, so the minimized-call bar reads
    // too light there. Deepen it with a dark scrim on Android only; iOS keeps
    // the pure native blur (no backgroundColor).
    ...(Platform.OS === "android" ? { backgroundColor: "rgba(0,0,0,0.85)" } : null),
  },
  miniPlayerContent: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  miniPlayerLeft: {
    flexDirection: "row",
    alignItems: "center",
  },
  callIndicator: {
    width: 12,
    height: 12,
    borderRadius: 6,
    backgroundColor: "#FFC107",
    marginRight: 12,
  },
  callIndicatorConnected: {
    backgroundColor: "#4CAF50",
  },
  miniPlayerTitle: {
    fontSize: 14,
    fontWeight: "600",
    color: "#FFFFFF",
  },
  miniPlayerStatus: {
    fontSize: 12,
    color: "rgba(255,255,255,0.7)",
    marginTop: 2,
  },
  miniPlayerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  miniPlayerButton: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: "rgba(255,255,255,0.2)",
    justifyContent: "center",
    alignItems: "center",
  },
  miniPlayerEndButton: {
    backgroundColor: "#FF3B30",
  },

  // Incoming call modal styles
  incomingModalContainer: {
    flex: 1,
    // FULLY OPAQUE. This surface is Android-only — renderIncomingCallModal
    // returns null on iOS, where CallKit owns the incoming UI — and expo-blur's
    // Android blur is weak, so the BlurView on top does not hide what is behind it.
    // The previous rgba(0,0,0,0.92) therefore let 8% of the app show through: visibly
    // unfinished, and a privacy leak, since the app-lock is deliberately suppressed
    // while a call surface covers the app, making this surface the only thing hiding
    // chat content while the device is otherwise locked.
    backgroundColor: "#000000",
  },
  incomingModalBlur: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
  },
  incomingContent: {
    alignItems: "center",
    paddingHorizontal: 32,
  },
  incomingAvatarContainer: {
    marginBottom: 24,
  },
  incomingAvatar: {
    width: 120,
    height: 120,
    borderRadius: 60,
    backgroundColor: "rgba(255,255,255,0.2)",
    justifyContent: "center",
    alignItems: "center",
    borderWidth: 3,
    borderColor: "#4CAF50",
  },
  incomingAvatarText: {
    fontSize: 48,
    fontWeight: "600",
    color: "#FFFFFF",
  },
  incomingAvatarImage: {
    width: 114,
    height: 114,
    borderRadius: 57,
  },
  incomingName: {
    fontSize: 28,
    fontWeight: "600",
    color: "#FFFFFF",
    marginBottom: 8,
    maxWidth: "85%",
    paddingHorizontal: 16,
    textAlign: "center",
  },
  incomingType: {
    fontSize: 16,
    color: "rgba(255,255,255,0.7)",
    marginBottom: 48,
  },
  incomingActions: {
    flexDirection: "row",
    justifyContent: "center",
    gap: 80,
    marginTop: 16,
  },
  incomingButtonWrapper: {
    alignItems: "center",
  },
  declineButton: {
    width: 80,
    height: 80,
    borderRadius: 40,
    backgroundColor: "#FF3B30",
    justifyContent: "center",
    alignItems: "center",
    shadowColor: "#FF3B30",
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.4,
    shadowRadius: 8,
    elevation: 8,
  },
  acceptButton: {
    width: 80,
    height: 80,
    borderRadius: 40,
    backgroundColor: "#34C759",
    justifyContent: "center",
    alignItems: "center",
    shadowColor: "#34C759",
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.4,
    shadowRadius: 8,
    elevation: 8,
  },
  incomingButtonText: {
    fontSize: 15,
    fontWeight: "500",
    color: "#FFFFFF",
    marginTop: 12,
  },

  // Call ended toast styles
  toastOverlay: {
    ...StyleSheet.absoluteFill,
  },
  toastContainer: {
    position: "absolute",
    alignSelf: "center",
    borderRadius: 24,
    overflow: "hidden",
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.3,
    shadowRadius: 8,
    elevation: 10,
  },
  toastBlur: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 16,
    paddingVertical: 10,
    gap: 8,
  },
  toastIconContainer: {
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: "rgba(255, 59, 48, 0.2)",
    justifyContent: "center",
    alignItems: "center",
  },
  toastText: {
    fontSize: 15,
    fontWeight: "600",
    color: "#FFFFFF",
  },
});
