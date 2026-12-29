/**
 * Call Manager
 * Main orchestrator for call lifecycle management
 * Coordinates WebRTC, signaling, and state
 *
 * Refactored to use composition pattern with handlers:
 * - P2PCallHandler: 1:1 peer-to-peer calls
 * - GroupCallHandler: Group calls with SFU
 * - SignalingHandler: PubSub signaling events
 */

import { EventEmitter } from "@/shared/EventEmitter";
import { spaceMicrophoneHold } from "@/core/use-cases/spaces/microphoneHold";
import { logger } from "@/infrastructure/logger";
import { callTag } from "@/infrastructure/logger/callTag";
import { CallMediaAfterEndError } from "../media/releaseLocalStream";
import { teardownLog } from "@/infrastructure/logger/teardownLog";
import type { UnblockInFlight } from "@/data/repositories/OutboxRepository";
import {
  getLocalFirstInfra,
  subscribeInfraChange,
  tryGetLocalFirstInfra,
} from "@/infrastructure/CompositionRoot";
import { authStore } from "@/state/stores/authStore";
import type { TurnService } from "@/infrastructure/turn";
import type { RpcClient } from "@/infrastructure/sync/types";
import { WebRTCManager, ensureCameraPermission, ensureMicrophonePermission } from "./WebRTCManager";
import { SFUClient } from "./SFUClient";
import {
  CallSignaling,
  logFrameFailure,
  ownMediaOf,
  sendBestEffort,
  type GroupCallEvent,
  type GroupCallRing,
} from "./CallSignaling";
import { P2PCallHandler, GroupCallHandler, SignalingHandler } from "./handlers";
import { MeshCalls, type AddBlocked } from "./meshCalls";
import { logRingSeen, type RingVia } from "./callTiming";
import { logRingOutcomes } from "../native/ringOutcomes";
import { CONTACTS_CHANGED } from "@/infrastructure/records/recordProjections";
import type { MeshInbound } from "@/calling/mesh/MeshSignaling";
import { AddCallEndedError, CallCannotTakeError, type AddAnswer } from "@/calling/mesh/addPicker";
import type { LocalProfile, PendingInvitee } from "@/calling/mesh/meshParticipants";
import { meshCallTitle } from "@/calling/mesh/meshParticipants";
import { AppState, Platform, type AppStateStatus } from "react-native";
import { CallAudioController } from "../audio/CallAudioController";
import { getCallKeepService } from "../native/CallKeepService";
import { getSystemCall } from "../native/SystemCall";
import { isOtherCallInTheWay } from "../systemLine";
import {
  clearHeldDeclines,
  declineBeforeManager,
  holdDecline,
  queueDecline,
  takeHeldDeclines,
  type NativeDeclineOutcome,
} from "./nativeDecline";
import { DIRECT_RING, ringFields, type NativeRing } from "../native/callKitRing";
import { noteMeshDecline } from "@/calling/mesh/meshDeclines";
import { recordCallLocal } from "@/core/use-cases/calls";
import { holdBackgroundTimeUntil } from "@/calling/endBackgroundTime";
import { endSpace, type SpaceDeps } from "@/core/use-cases/spaces";
import type { SpaceIntent } from "@/infrastructure/sync/applyHandlers/spaces";
import {
  RING_TIMEOUT_MS,
  CONNECT_TIMEOUT_MS,
  RECONNECT_TIMEOUT_MS,
  isStaleInviteAt,
  CANCELLED_CALLID_TTL_MS,
  MAX_CANCELLED_CALLIDS,
  RING_END_WORD_MS,
} from "./constants";
import { oneToOneCaptureConstraints } from "@/calling/media/videoSenderPolicy";
import {
  Call,
  CallState,
  CallType,
  CallDirection,
  CallEndReason,
  CallParticipant,
  CallParticipantRole,
  CallInvitePayload,
  CallRejectPayload,
  CallEndPayload,
  ICECandidatePayload,
  ParticipantConnectionState,
  ReactionPayload,
  type VideoConsentAnswer,
  type VideoConsentResult,
  SPACE_REACTIONS,
  getCallerName,
  getCalleeName,
  isIncomingRinging,
  callKind,
  isDepartingTile,
  nativeCallIdOf,
  ringIsCall,
  type CallBlockScope,
  type CallEndedByBlock,
} from "../types/CallTypes";
import { knownPeerName } from "@/shared/formatters/userDisplay";
import { switchLocalCamera, type CameraFacing } from "../media/cameraFacing";
import { PipVideoSource } from "@/calling/media/pipVideoSource";
import { PipAvatar, pipAvatarSubject, type PipIdentity } from "@/calling/media/pipAvatar";
import { openPlainMedia } from "@/shared/plainMedia";
import { setNtfyPipPlaceholder } from "anchat-ntfy";
import { startCallTick } from "@/calling/native/callTick";
import { resolveUserAvatarInfo } from "@/shared/avatarContext";
import type { OwnRingWord } from "@/calling/ownRingWord";

// =============================================================================
// Types
// =============================================================================

export interface CallManagerConfig {
  userId: string;
  displayName?: string;
  avatarUrl?: string;
  /**
   * TURN credential pre-flight + ICE-server source. DI'd so CallManager + its
   * handlers never touch the infra service-locator deep in code — composition
   * root is still the only place that resolves `infra.turnService`.
   *
   * A PROVIDER, not the instance — see `rpc` below for why.
   */
  turnService: () => TurnService;
  /**
   * Direct RPC client for the REAL-TIME call control plane (`call.start` ring
   * trigger at initiate; same class as turn.credentials / signaling.relay).
   * A call invite is a time-bounded, fail-fast signal — like a SIP INVITE
   * bounded by its RFC 3261 Timer B — so it must NOT ride the durable
   * at-least-once outbox: queued delivery rings
   * the callee after the caller gave up (the exact ghost-ring class the
   * cancelled-callId/staleness guards exist to suppress). Durable call
   * HISTORY sync stays on the outbox (recordCompletedCall) — the server
   * dedupes by callId idempotency.
   *
   * A PROVIDER, not the instance. The CallManager deliberately OUTLIVES the
   * infra that supplies it: backgrounding during a call stops the WebSocket,
   * and coming back rebuilds the whole infra — but `initializeCallManager`
   * adopts the live instance rather than tearing a live call down. Injecting
   * the client by value froze that instance onto the rpc client that had just
   * been stopped, and nothing re-initializes it once the call ends, so from
   * that moment on EVERY call failed with "WsRpcClient stopped" until the app
   * was reloaded (seen on a phone).
   *
   * A dependency whose lifetime is shorter than its consumer's has to be
   * resolved per use, not captured. `CallSignaling` already does exactly this
   * (`getLocalFirstInfra().signaling` on every access) — which is precisely why
   * signalling survived the rebuild while these two did not.
   */
  rpc: () => RpcClient;
  /** What the Space use cases need, resolved per use for the same reason as `rpc`. */
  spaces: () => SpaceDeps;
  /**
   * Is the infra behind `rpc` / `turnService` present right now?
   *
   * Only the two BEST-EFFORT paths ask this: the TURN prefetch and the direct
   * call-end cancel signal. Both run off a lifecycle event that can land inside
   * the window where session recovery has torn the infra singleton down and not
   * yet rebuilt it, and in that window "there is nothing to reach yet" is a
   * legitimate state, not a failure — the prefetch warms on the next foreground,
   * and the durable outbox still carries the call-end row.
   *
   * Every CALL-FLOW access goes through the providers, which THROW when the
   * infra is missing. That is deliberate: a call that needs TURN or the ring
   * trigger and has no infra is a real error and must surface, not fail
   * obscurely later against a client that is not there.
   */
  hasInfra: () => boolean;
}

// =============================================================================
// Call Manager Class
// =============================================================================

/** The notification's declines a manager holds by id: the ledger's bound, a locked ring twice. */
const MAX_NOTIFICATION_DECLINES = 32;
/** How long the manager's judging waits for the notification's declines to be read and marked. */
const NOTIFICATION_DECLINES_BOUND_MS = 3_000;

/** The states a deferred camera may be acquired in (the keep-awake hook's set). */
const DEFERRED_VIDEO_STATES: ReadonlySet<CallState> = new Set([
  CallState.CONNECTING,
  CallState.CONNECTED,
  CallState.RECONNECTING,
]);

export class CallManager extends EventEmitter {
  private config: CallManagerConfig;
  private webrtcManager: WebRTCManager | null = null;
  private sfuClient: SFUClient | null = null;
  private signaling: CallSignaling | null = null;
  /** The add on its way (`addToCall`): whom it adds, their local profiles as read, its promise. */
  private addRunning: {
    invitees: string[];
    profiles: Map<string, LocalProfile>;
    promise: Promise<AddAnswer>;
  } | null = null;
  private currentCall: Call | null = null;
  /** The 1:1 start being placed, until it painted or was refused (`initiateCall`'s single flight). */
  private outgoingStart: { calleeId: string; promise: Promise<Call> } | null = null;
  private isInitialized = false;
  /** The initialize() in flight, so a second caller joins it. */
  private initializing: Promise<void> | null = null;
  /** Bumped by cleanup(): a run that finds it changed was cleaned up under it. */
  private lifecycle = 0;

  // What the native Android PiP overlay is handed: the shown party's stream
  // while their camera is on, nothing (the avatar) while it is off (a camera turned off froze its last frame in the window).
  private readonly pip = new PipVideoSource(url => getCallKeepService().updatePipStream(url));
  // And what it draws while it has no video: the shown person's avatar picture,
  // the initials only when there is none.
  // Android only: the iOS window is the remote RTCView's own (RemoteFullScreen),
  // and opening a decrypted copy there would leave a plaintext file nothing shows.
  private readonly pipIdentities = new Map<string, PipIdentity>();
  private readonly pipAvatar =
    Platform.OS === "android"
      ? new PipAvatar(
          {
            // Loaded when first asked: the avatar's download path reaches the
            // session and network stack, which the call manager does not
            // otherwise load (and its specs do not provide).
            findFile: async who =>
              (await import("@/ui/UserAvatar/avatarFile")).userAvatarFileOf(who),
            // The window shows it while the app is in the background: the
            // background sweep spares it.
            open: sealed => openPlainMedia(sealed, { shownInBackground: true }),
          },
          p =>
            setNtfyPipPlaceholder(p.name, p.picturePath).catch(err =>
              logger.warn("call.pip_placeholder_failed", { error: String(err) }),
            ),
        )
      : null;

  // iOS only: true while local video is auto-paused because the app is
  // backgrounded (iOS can't capture the camera in the background). Restored on
  // foreground. Lets foreground re-enable ONLY video we paused (not video the
  // user turned off themselves).
  private videoPausedForBackground = false;

  // Timeouts
  private ringTimeout: ReturnType<typeof setTimeout> | null = null;
  private connectTimeout: ReturnType<typeof setTimeout> | null = null;
  /** The connect deadline was armed again for a restart (`extendConnectTimeoutForRestart`). */
  private connectDeadlineExtended = false;
  private reconnectTimeout: ReturnType<typeof setTimeout> | null = null;
  private iceRestartTimeout: ReturnType<typeof setTimeout> | null = null;

  // ICE candidate queue
  private pendingIceCandidates: Map<string, ICECandidatePayload[]> = new Map();

  // Video toggle debounce
  private lastVideoToggleTime: number = 0;
  // Audio→video upgrade re-entrancy guard: the camera permission dialog
  // outlives the toggle debounce; a second tap must not start a second
  // capture/renegotiation.
  // The call whose camera is being acquired (`addCameraTrack`): ONE guard for
  // the user's upgrade and the deferred resume, so two triggers never add two
  // tracks (two video m-lines). A Call, not a flag: an acquire that outlives its
  // call must not hold the next one's.
  private cameraInFlight: Call | null = null;
  /** Bumped by every explicit user video toggle: an acquire in flight sees whether the user changed their mind. */
  private videoIntentEpoch = 0;
  private static readonly VIDEO_TOGGLE_DEBOUNCE_MS = 500;
  /** How long an ended call keeps its sessions for its end signals to get out. */
  private static readonly END_SIGNALS_WAIT_MS = 5_000;
  /** Tries at claiming an answered call before it ends as an error. */
  /** The answer under way, if any — see acceptCall. */
  private accepting: { callId: string; promise: Promise<void> } | null = null;
  /** The end work of calls ended here that has not settled yet — see startEnd. */
  private endWork = new Set<Promise<void>>();
  /** End work a teardown already waited out once: not waited for again. */
  private abandonedEndWork = new WeakSet<Promise<void>>();
  /** How often a teardown ends a call that was seated while it waited. */
  private static readonly TEARDOWN_PASSES = 3;

  // Handlers (composition pattern)
  private p2pHandler: P2PCallHandler;
  /** The mesh call of up to 4: beside the 1:1 and Space handlers. */
  private readonly mesh: MeshCalls;
  private groupHandler: GroupCallHandler;
  private signalingHandler: SignalingHandler;

  // Sole owner of call audio feedback (ringback/ringtone/busy/ended + session).
  private audioController: CallAudioController | null = null;

  // Ghost-ring guard (Bug A): callIds that received an end/cancel/timeout,
  // mapped to their expiry timestamp. Lets a cancel that arrives BEFORE the
  // invite (signaling reorder) suppress the not-yet-seated ring. Bounded by
  // TTL + a hard cap.
  private recentlyCancelledCallIds: Map<string, number> = new Map();

  // callIds THIS device declined and the server took, same TTL and cap.
  // Apart from the cancelled ones because they are a different fact: an invite
  // for a cancelled call is dropped in silence (its caller already knows), one
  // for a call this device declined is answered with the decline.
  private recentlyDeclinedCallIds: Map<string, number> = new Map();
  /**
   * The 1:1 rings declined on Android's notification (`callDeclineLedger.ts`): declined here for
   * the manager's life, not the 60 s of a call id remembered declined (a call id never comes
   * back). Bounded at `MAX_NOTIFICATION_DECLINES` (twice the ledger's: a locked ring's id and its
   * real one), the oldest let go first.
   */
  private notificationDeclined = new Set<string>();
  /** The notification's declines being read and marked (Android, at the seat); null once marked. */
  private notificationDeclines: Promise<void> | null = null;

  // callIds another device of this account answered, whichever way the
  // word came: its `call.ring-word` (ownRingWord.ts), the caller's `call.taken` over a
  // live session, or a ring end under the account's own key. Same TTL and cap. Read by a
  // ring the caller's ring end stopped before the word was in (unsettledRingEnds).
  private takenElsewhereCallIds: Map<string, number> = new Map();

  // callIds another device of this account declined: its `call.ring-word`.
  // Same TTL and cap, read where the taken ones are (ownWordOf). Apart from them because
  // the call ends here as another fact: declined, not answered.
  private declinedElsewhereCallIds: Map<string, number> = new Map();

  // A ring the CALLER's ring end stopped here: that seal is the same for a cancel
  // and for "another device of yours answered / declined", so the call ended at once
  // (the ring must stop) and was kept as missed at once; only its notice waits for the
  // word, at most RING_END_WORD_MS (ringEndWord). By callId. Each entry goes when
  // it settles (the word, its timer, or the reset): nothing is left for a reader
  // that never comes.
  private unsettledRingEnds = new Map<
    string,
    { settle: () => void; word: Promise<OwnRingWord | null> }
  >();

  // callIds this device kept as MISSED although they rang here (a caller's ring end,
  // or a ring over before it was seated). The account's word that another device
  // answered or declined, coming after the row was written, takes the row back or keeps
  // it as the decline, and its notice goes (noteOwnWord). Same TTL and cap as the others.
  private missedHereCallIds: Map<string, number> = new Map();

  // Double-fire guard: callIds currently mid-seat in processIncomingInvite. One
  // logical invite arrives via TWO paths (the WS calls topic AND the ntfy/VoIP
  // push) ~130ms apart; the await resolveUserProfile between the dedupe read and
  // setCurrentCall opens a TOCTOU window where both would seat the call. Claimed
  // synchronously before that await, released in finally.
  private seatingCallIds = new Set<string>();
  /**
   * The offer a second delivery of a call carried while its first was mid-seat,
   * taken by the seat when the first carried none (a push ring's payload has no offer).
   */
  private offersWhileSeating = new Map<string, string>();

  // TURN-credential warmup subscription (Bug B): keeps the cred cache warm on
  // foreground so the first call's background ensureFresh() is a cache hit.
  private appStateSub: { remove: () => void } | null = null;

  constructor(config: CallManagerConfig) {
    super();
    this.config = config;

    // Initialize handlers
    this.p2pHandler = new P2PCallHandler(this);
    this.groupHandler = new GroupCallHandler(this);
    this.signalingHandler = new SignalingHandler(this);
    this.mesh = new MeshCalls({
      getUserId: () => this.getUserId(),
      getCurrentCall: () => this.currentCall,
      setCurrentCall: call => this.setCurrentCall(call),
      updateCallState: state => this.updateCallState(state),
      emit: (event, ...args) => this.emit(event, ...args),
      getWebRTCManager: () => this.webrtcManager,
      setWebRTCManager: manager => this.setWebRTCManager(manager),
      getSignaling: () => this.signaling,
      resolveUserProfile: userId => this.resolveUserProfile(userId),
      clearCallTimers: () => this.clearCallTimers(),
      getTurnService: () => this.getTurnService(),
      // A group call's seat ops, judge, ledger and history: the account's.
      groupCalls: () => getLocalFirstInfra().groupCalls,
      nativeRingEnded: callId => getCallKeepService().reportCallEnded(callId, CallEndReason.ERROR),
      direct: () => this.p2pHandler,
      isInCall: () => this.isInCall(),
      isLive: call => this.isLive(call),
      endCallInternal: (reason, opts) => this.endCallInternal(reason, opts),
      startRingTimeout: () => this.startRingTimeout(),
      clearRingTimeout: () => this.clearRingTimeout(),
      startCallTick: (intervalMs, onTick) => startCallTick(intervalMs, onTick),
    });

    // The native Android PiP overlay resolves the remote VideoTrack by the
    // stream's react tag. What it is handed follows the same facts the call
    // screen draws from (PipVideoSource): a stream, each party's camera, who
    // speaks, who left. updatePipStream is a no-op on iOS.
    this.on("call:remote_stream", ({ userId, stream }) => {
      const s = stream as unknown as { toURL(): string; getVideoTracks(): unknown[] };
      this.pip.stream(userId, s.toURL(), s.getVideoTracks().length > 0);
      this.showPipAvatar();
    });
    this.on("call:participant_joined", ({ participant }) => {
      const p = participant as CallParticipant;
      this.pip.video(p.userId, p.isVideoEnabled);
      // A person rung and not (yet) in the call is nobody the window shows.
      if (p.meshStatus === "ringing" || isDepartingTile(p.meshStatus)) {
        this.pipIdentities.delete(p.userId);
      } else {
        this.pipIdentities.set(p.userId, {
          userId: p.userId,
          displayName: p.displayName ?? "",
          avatarUrl: p.avatarUrl,
          encryptionKey: p.avatarEncryptionKey,
          isUserAvatar: p.isUserAvatar,
        });
      }
      this.showPipAvatar();
    });
    this.on("call:participant_speaking", ({ userId, isSpeaking }) => {
      if (isSpeaking) this.pip.speaking(userId);
      this.showPipAvatar();
    });
    this.on("call:participant_left", ({ userId }) => {
      this.pip.forget(userId);
      this.pipIdentities.delete(userId);
      this.showPipAvatar();
    });
  }

  /** The Android window's placeholder follows whom it shows. */
  private showPipAvatar(): void {
    this.pipAvatar?.show(pipAvatarSubject(this.pip.shownParty(), this.pipIdentities));
  }

  // ===========================================================================
  // Initialization
  // ===========================================================================

  async initialize(): Promise<void> {
    if (this.isInitialized) {
      return;
    }
    // Seated is announced before initialize() finishes (initializeCallManager
    // seats first, so a decline made meanwhile finds its manager), so a hook
    // that reads the seat can call this while the first call is still out. It
    // joins that call: a second run would build a second CallSignaling and
    // subscribe the account twice.
    if (this.initializing) {
      return this.initializing;
    }
    const run = this.runInitialize();
    this.initializing = run;
    try {
      await run;
    } finally {
      this.initializing = null;
    }
  }

  /**
   * One run of initialize(), all or nothing. The manager is the one owner of
   * what a run builds (signaling, audio controller, AppState listener), and
   * cleanup() already releases all of it, so the run releases its own part on
   * every way out that is not "ready":
   *   - it throws: nothing stays behind, so a later initialize() (a screen's
   *     autoInitialize, the call route) starts from nothing instead of building
   *     a second CallSignaling over the first one's handlers and subscription;
   *   - cleanup() ran while it was awaiting (an account teardown): the manager
   *     is gone, so the run stops and undoes the subscribe it just got, instead
   *     of marking a cleaned manager ready.
   */
  private async runInitialize(): Promise<void> {
    const generation = this.lifecycle;
    const signaling = new CallSignaling(this.config.userId);
    this.signaling = signaling;
    const undo = (): void => {
      // cleanup() ran under this run: it already released the signaling and
      // everything else, and the fields now belong to whoever owns the manager.
      if (generation !== this.lifecycle) return;
      signaling.cleanup();
      if (this.signaling === signaling) this.signaling = null;
      if (this.audioController) {
        this.audioController.dispose();
        this.audioController = null;
      }
      if (this.appStateSub) {
        this.appStateSub.remove();
        this.appStateSub = null;
      }
      this.isInitialized = false;
    };

    try {
      this.signalingHandler.setupSignalingHandlers(signaling);
      // What `call.media` and `group.media` say of this device's own audio and
      // video: the call's live local state, never its participant entry.
      signaling.setOwnMediaReader(callId =>
        ownMediaOf(this.currentCall, callId, this.webrtcManager?.hasLiveVideoTrack() ?? false),
      );
      signaling.on("mesh_frame", (frame: MeshInbound) => {
        void this.mesh.handler.onFrame(frame).catch((err: unknown) => {
          logger.warn("call.mesh.frame_failed", {
            type: String(frame.data.type),
            error: String(err),
          });
        });
      });
      // A group call's ring, control frames and unconfirmed joins.
      signaling.on("mesh_ring", (ring: GroupCallRing) => {
        // After the notification's declines are marked (Android), as an invite is.
        const marked = this.notificationDeclines;
        void (marked ? marked.then(() => this.mesh.onRing(ring)) : this.mesh.onRing(ring)).catch(
          (err: unknown) => logger.warn("call.mesh.ring_failed_here", { error: String(err) }),
        );
      });
      signaling.on("group_event", (evt: GroupCallEvent) => {
        void this.mesh
          .onGroupEvent(evt)
          .catch((err: unknown) =>
            logger.warn("call.mesh.group_event_failed", { type: evt.type, error: String(err) }),
          );
      });
      signaling.on("mesh_unannounced", ({ callId }: { callId: string }) => {
        this.mesh.onUnannounced(callId);
      });
      signaling.on("mesh_changed", ({ callId }: { callId: string }) => {
        this.mesh.onCallChanged(callId);
      });
      signaling.on(
        "mesh_party_leaving",
        ({ callId, userId, joinSeq }: { callId: string; userId: string; joinSeq: number }) => {
          this.mesh.onPartyLeaving(callId, userId, joinSeq);
        },
      );

      await signaling.subscribeToIncomingCalls();
      if (generation !== this.lifecycle) {
        logger.info("call.initialize_abandoned", { reason: "cleaned_up_during_subscribe" });
        // cleanup() ran BEFORE this subscribe landed, so its unsubscribe did not
        // cover the subscription made after it.
        signaling.cleanup();
        return;
      }

      // Single audio owner — subscribes to this manager's own call events.
      this.audioController = new CallAudioController(this);
      this.audioController.attach();

      this.isInitialized = true;

      // TURN warmup (Bug B): warm the credential cache now (cold start is
      // effectively a foreground) and on every foreground transition, so the
      // first call's background ensureFresh() is a cache hit → invite goes out
      // fast instead of paying the ~1s TURN RPC on the call path. Gated on
      // !hasValidCredentials() so background↔active flaps don't spam the RPC.
      this.warmTurnCredentials();
      // What the ring pushes that came while JS was not looking came to (the native trace).
      void logRingOutcomes();
      const appState = AppState.addEventListener("change", (next: AppStateStatus) => {
        if (next === "active") {
          this.warmTurnCredentials();
          void logRingOutcomes();
          void this.resumeDeferredVideo();
          this.resumeVideoAfterBackground();
          // A group call's leave that did not reach the server goes again.
          void this.mesh.retryOwedLeaves();
        } else if (next === "background") {
          this.pauseVideoForBackground();
        }
      });
      // The network back (the socket connected again), as the outbox reads it.
      const offRpc = this.onNetworkBack(() => void this.mesh.retryOwedLeaves());
      // A contact record laid: a person a group call took, no contact any more, is refused
      // at their next join (`MeshCalls.contactsChanged`).
      const offContacts = this.onContactsChanged(() => {
        this.mesh.contactsChanged().catch((err: unknown) =>
          logger.warn("call.mesh.contacts_reread_failed", {
            error: err instanceof Error ? err.name : "unknown",
          }),
        );
      });
      this.appStateSub = {
        remove: () => {
          appState.remove();
          offRpc();
          offContacts();
        },
      };
    } catch (err) {
      undo();
      throw err;
    }

    console.log("[CallManager] Initialized for user:", this.config.userId);
  }

  /**
   * Best-effort TURN credential prefetch (Bug B). Non-fatal: a warmup failure is
   * NOT surfaced here — the real failure (if any) surfaces at call time via the
   * initiateCall background path (call:error → "Couldn't connect"). The catch
   * only prevents an unhandled rejection for this prefetch.
   */
  private warmTurnCredentials(): void {
    // Fires on every foreground, including the one during a session recovery
    // where the infra singleton is momentarily absent. Nothing to warm then;
    // the next foreground does it. See CallManagerConfig.hasInfra.
    if (!this.config.hasInfra()) return;
    const turn = this.getTurnService();
    if (turn.hasValidCredentials()) return; // the stock holds one — nothing to do
    // The stock is the schedule's: a refill that fell due is run now. Never a take:
    // a credential is bound to the call that takes it, and a warm-up is no call.
    turn.foregrounded();
  }

  /**
   * The deferred-camera flow (iOS/Android background video). A VIDEO call
   * accepted/initiated while backgrounded started AUDIO-ONLY because the OS
   * blocks background camera capture; the camera is acquired + renegotiated via
   * addVideoTrack (perfect negotiation) once the app is `active`.
   *
   * Two facts must both hold, and either can come last: the app is active (the
   * AppState edge) and the call is connected (the CONNECTED transition). Both
   * trigger this method; it is idempotent, so whichever comes second finds the
   * work done. It acts only on a call that is connecting, connected or
   * reconnecting (an outgoing call still ringing has nothing to send a camera
   * to), and waits for the local media too: a track added before
   * `initializeLocalMedia` finished would be overwritten by its audio-only stream.
   * It never acquires a camera the user switched off. A failure is logged with
   * its cause, ends the deferral (no later edge retries silently) and leaves the
   * call up as audio.
   */
  async resumeDeferredVideo(): Promise<void> {
    const call = this.currentCall;
    const webrtc = this.webrtcManager;
    if (!call || !webrtc || !this.deferredVideoWanted(call, webrtc)) return;
    try {
      console.log("[CallManager] Foreground — acquiring deferred camera for video call");
      const intentAtStart = this.videoIntentEpoch;
      const localStream = await this.addCameraTrack(call, webrtc);
      // Another acquire (the user's) is running for this call and does the work.
      if (!localStream) return;
      // The call can end while the camera is being acquired. Everything below
      // would put it back: the media service, and a state emit that re-seats
      // it in the call store as a live call — a call screen nothing can close.
      if (!this.isLive(call)) return;
      // The track exists now; the user's LATEST intent decides what it does.
      // Off: it stays off. On (also after an off and an on while it was being
      // acquired — that second tap found this acquire in flight and left the
      // intent here): it stays on, and the peer is told if the intent moved.
      if (!call.isLocalVideoEnabled) {
        // The track joined the stream all the same: the store learns it, so the
        // own tile finds it when the camera is turned on again.
        this.emit("call:local_stream", localStream);
        this.applyLocalVideoActive(false);
        return;
      }
      // Camera is now live — upgrade the Android media FGS to include the camera
      // type (it was started mic-only for the deferred-camera case) so capture
      // survives a subsequent backgrounding. No-op on iOS.
      getCallKeepService().startCallMediaService({ isVideo: true });
      // Mark local video on + re-emit so the local self-view mounts, mirroring
      // enableVideo(). The REMOTE learns via the renegotiated track
      // (addVideoTrack → track:added → remoteVideoEnabled), same channel as
      // enableVideo — media_state only when the user changed their mind meanwhile.
      this.emit("call:local_stream", localStream);
      if (this.videoIntentEpoch !== intentAtStart) this.applyLocalVideoActive(true);
      else this.emit("call:state_changed", { call, previousState: call.state });
    } catch (err) {
      if (!this.isLive(call)) return;
      logger.error("call.deferred_video_failed", { callId: call.callId, cause: String(err) });
      // The call is audio-only: the self-view, the toggle and the peer's tile
      // (which would keep a black "camera on") must say so.
      this.applyLocalVideoActive(false);
      // Ended: a later edge must not re-acquire the camera behind the user's back.
      webrtc.clearVideoDeferral();
    }
  }

  /** Every fact `resumeDeferredVideo` needs before it may acquire the camera. */
  private deferredVideoWanted(call: Call, webrtc: WebRTCManager): boolean {
    return (
      webrtc.isVideoDeferred() &&
      call.callType === CallType.VIDEO &&
      this.isLive(call) &&
      DEFERRED_VIDEO_STATES.has(call.state) &&
      call.isLocalVideoEnabled &&
      AppState.currentState === "active" &&
      webrtc.hasLocalMedia() &&
      this.cameraInFlight !== call
    );
  }

  /**
   * The one place a camera track is added to a live call. Null when another
   * acquire for this call is already running (it does the work); the guard is
   * the call, released when the acquire settles, and dropped with the call.
   */
  private async addCameraTrack(
    call: Call,
    webrtc: WebRTCManager,
  ): Promise<Awaited<ReturnType<WebRTCManager["addVideoTrack"]>> | null> {
    if (this.cameraInFlight === call) return null;
    this.cameraInFlight = call;
    try {
      return await webrtc.addVideoTrack(
        call.mesh ? webrtc.captureConstraints() : oneToOneCaptureConstraints(),
      );
    } finally {
      if (this.cameraInFlight === call) this.cameraInFlight = null;
    }
  }

  /**
   * `call:started` and `call:state_changed` are what seat a call on screen and
   * in CallKit. One carrying a call that has already ended — the tail of an
   * await that outlived a hangup — would put it back as a live call with
   * nothing left to end it, which is the call screen only killing the app
   * cleared. Every emit site guards its own side effects; this is the floor
   * under all of them.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  override emit(event: string, ...args: any[]): boolean {
    const call: Call | undefined =
      event === "call:started"
        ? args[0]
        : event === "call:state_changed"
          ? args[0]?.call
          : undefined;
    if (call && !this.isLive(call)) {
      logger.info("call.emit_for_ended_call_dropped", { event, callId: call.callId });
      return false;
    }
    return super.emit(event, ...args);
  }

  /**
   * `call` is still the call this device is in. The one test every step after
   * an await uses: a call can end during any of them.
   */
  isLive(call: Call): boolean {
    return this.currentCall === call && call.state !== CallState.ENDED;
  }

  /** Sole owner of call-audio feedback. Null until initialize() has run. */
  getAudioController(): CallAudioController | null {
    return this.audioController;
  }

  isReady(): boolean {
    return this.isInitialized;
  }

  /**
   * Whether the incoming-calls subscription is on `stack`, the signaling of the
   * infra standing now. False while it is not subscribed at all.
   */
  isSubscribedOn(stack: unknown): boolean {
    return this.signaling?.incomingCallsStack() === stack;
  }

  /** Move the incoming-calls subscription to the stack current now. */
  async resubscribeIncomingCalls(): Promise<void> {
    if (!this.signaling) throw new Error("CallManager has no signaling to resubscribe");
    await this.signaling.resubscribeIncomingCalls();
  }

  getCurrentCall(): Call | null {
    return this.currentCall;
  }

  getSignaling(): CallSignaling | null {
    return this.signaling;
  }

  getTurnService(): TurnService {
    return this.config.turnService();
  }

  getRpc(): RpcClient {
    return this.config.rpc();
  }

  /**
   * `run` each time the account socket connects again (the network is back). A client that
   * cannot say so (none yet) is said, and nothing is run: the app's next active edge retries.
   */
  /** `run` at each contact record laid; nothing (said) when the account's stack is not built. */
  private onContactsChanged(run: () => void): () => void {
    try {
      return getLocalFirstInfra().emitter.on(CONTACTS_CHANGED, run);
    } catch (err) {
      logger.warn("call.mesh.contacts_unwatched", {
        error: err instanceof Error ? err.name : "unknown",
      });
      return () => undefined;
    }
  }

  private onNetworkBack(run: () => void): () => void {
    let rpc: RpcClient | null = null;
    try {
      rpc = this.getRpc();
    } catch {
      rpc = null;
    }
    if (typeof rpc?.onStateChange !== "function") {
      logger.warn("call.network_back_unwatched", {});
      return () => undefined;
    }
    return rpc.onStateChange(state => {
      if (state === "connected") run();
    });
  }

  /**
   * Ask the signaling socket to prove it is alive. A call's media dropping is
   * the strongest hint there is that the network changed under it, and a
   * socket killed by that change keeps reading "connected" until something
   * notices — every frame of the recovery goes into it meanwhile.
   */
  checkSignalingLiveness(): void {
    if (!this.config.hasInfra()) return;
    this.getRpc().checkLiveness?.("call_media_dropped");
  }

  /**
   * True when the signaling socket answered a probe within `maxWaitMs`, or was
   * replaced and is connected again within it. A socket that reads "connected"
   * after the phone slept may be dead; an answer must not ride it.
   */
  proveSignalingAlive(maxWaitMs: number): Promise<boolean> {
    if (!this.config.hasInfra()) return Promise.resolve(true);
    return this.getRpc().proveAlive("call_answer", maxWaitMs);
  }

  /** Resolves when signaling is connected, or after `maxWaitMs`. */
  waitForSignalingConnected(maxWaitMs: number): Promise<void> {
    if (!this.config.hasInfra()) return Promise.resolve();
    const rpc = this.getRpc();
    if (rpc.getConnectionState() === "connected") return Promise.resolve();
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        dispose();
        resolve();
      };
      const timer = setTimeout(done, maxWaitMs);
      const dispose = rpc.onStateChange(state => {
        if (state === "connected") done();
      });
    });
  }

  isInCall(): boolean {
    return (
      this.currentCall !== null &&
      this.currentCall.state !== CallState.IDLE &&
      this.currentCall.state !== CallState.ENDED
    );
  }

  updateUserConfig(updates: { displayName?: string; avatarUrl?: string }): void {
    if (updates.displayName !== undefined) {
      this.config.displayName = updates.displayName;
    }
    if (updates.avatarUrl !== undefined) {
      this.config.avatarUrl = updates.avatarUrl;
    }
  }

  // ===========================================================================
  // Config Accessors (for handlers)
  // ===========================================================================

  getUserId(): string {
    return this.config.userId;
  }

  getDisplayName(): string | undefined {
    return this.config.displayName;
  }

  getAvatarUrl(): string | undefined {
    return this.config.avatarUrl;
  }

  /** Does this account block `userId` — from everything (not only from
   *  calling)? A block stops the conversation both ways. Local
   *  DB only. */
  async blocksUser(userId: string): Promise<boolean> {
    return getLocalFirstInfra().blockRepo.isUserBlocked(this.config.userId, userId);
  }

  /** Does this account block `userId`'s CALLS (its `call-block` record's projection)? Its doors
   *  to them are silent, so their answer to a call of ours would be refused. Local
   *  DB only. */
  async blocksCallsOf(userId: string): Promise<boolean> {
    return getLocalFirstInfra().blockRepo.isCallBlocked(this.config.userId, userId);
  }

  /** Is this account's unblock of `userId` queued and not yet landed? The
   *  server holds the block until it does. */
  async unblockInFlight(userId: string): Promise<UnblockInFlight | null> {
    return getLocalFirstInfra().outboxRepo.unblockInFlightFor(userId);
  }

  /**
   * Resolve a user's full call-display profile from local DB in ONE pass.
   *
   * Single resolution point — replaces the four N+1 lookup sites that used
   * to scatter the same `findById → avatar_encryption_key column →
   * profile_picture_url` logic across calling components.
   *
   * Handlers call this once at Call construction (or participant join) and
   * persist the result on the `CallParticipant` entry. UI consumers read
   * via `getCaller(call) / getCallee(call)` or `call.participants` — never
   * issue their own user lookup.
   *
   * Local-DB only; no network round-trip. Returns partial profile (any
   * subset of fields may be undefined) — caller decides fallback strings.
   */
  async resolveUserProfile(userId: string | undefined): Promise<{
    displayName?: string;
    avatarUrl?: string;
    avatarEncryptionKey?: string;
    isUserAvatar?: boolean;
  }> {
    if (!userId) return {};
    try {
      const user = await getLocalFirstInfra().userRepo.findById(userId);
      if (!user) return {};
      const displayName = knownPeerName(user) ?? undefined;
      const avatarUrl = user.profile_picture_url || undefined;

      // The canonical `avatar_encryption_key` column is the only place the key lives.
      const info = resolveUserAvatarInfo(user);
      if (info.encryptionKey) {
        return {
          displayName,
          avatarUrl,
          avatarEncryptionKey: info.encryptionKey,
          isUserAvatar: info.isCustom,
        };
      }
      return { displayName, avatarUrl };
    } catch {
      // findById can throw during cold-boot if infra not initialized.
      // Caller has string fallbacks (UUID, "Unknown") for the undefined case.
      return {};
    }
  }

  // ===========================================================================
  // Internal State Management (for handlers)
  // ===========================================================================

  setCurrentCall(call: Call | null): void {
    this.currentCall = call;
  }

  getWebRTCManager(): WebRTCManager | null {
    return this.webrtcManager;
  }

  setWebRTCManager(manager: WebRTCManager | null): void {
    this.webrtcManager = manager;
  }

  getSFUClient(): SFUClient | null {
    return this.sfuClient;
  }

  setSFUClient(client: SFUClient | null): void {
    this.sfuClient = client;
  }

  /**
   * Factory for SFU client instances. Constructs a fresh SFUClient bound to
   * this CallManager's userId + turnService. Used by GroupCallHandler on
   * call initiation/join. Lifecycle: caller stores via setSFUClient, and
   * CallManager.cleanup disposes on call end.
   */
  constructSFUClient(): SFUClient {
    // Through the getter, not the config field: after an infra rebuild the
    // captured provider still resolves to the CURRENT TurnService.
    const sfu = new SFUClient(this.config.userId, this.getTurnService());
    // An unmute captures the microphone again: the permission is read first, and
    // its denial is the actionable one the overlay answers with the Settings sheet.
    sfu.setMicrophonePermission(ensureMicrophonePermission);
    return sfu;
  }

  // ===========================================================================
  // Incoming Invite Processing — unified entry point
  // ===========================================================================

  /**
   * Construct and seat a Call object from an incoming invite payload.
   *
   * Single converged entry point for all incoming-call sources:
   *   - WS signaling (`SignalingHandler.handleIncomingCall`)
   *   - VoIP push wake-up (`CallKeepService` native bridge)
   *   - Cold-start push tap (`useAppLifecycle` deferred processing)
   *
   * Replaces the legacy duplicate-state pattern (`callStore.incomingCall` +
   * `IncomingCallInfo`) — the Call domain object IS the single source of
   * truth for incoming-call UI; the `RINGING` state IS the pre-pickup phase.
   *
   * Idempotent on busy: if we're already in a call, returns `{ busy: true }`
   * and the WS-signaling caller fires `sendBusy`; the push-driven caller can
   * react however they need (typically reject via CallKit).
   */
  async processIncomingInvite(
    payload: CallInvitePayload,
    via: RingVia = "push",
  ): Promise<{ busy: boolean; call?: Call; dropped?: boolean; declined?: boolean }> {
    // Android: the notification's declines are marked first (read beside the seat). Null on iOS
    // and once marked: nothing is waited for.
    // MUTATION: not waited for — a ring declined while the app was killed, opened at once by the
    //   app's first pull, rings again.
    if (this.notificationDeclines) await this.notificationDeclines;
    // Cross-account guard (multi-account on one device). processIncomingInvite is
    // the single converged entry for EVERY incoming-call source (WS signaling,
    // VoIP push, cold-start), so it is the one reliable place to key the ring on
    // the LIVE active identity (authStore) rather than this.getUserId() — which is
    // frozen at construction and, on a CallManager/CallSignaling instance that
    // leaked across an account switch, still equals the PREVIOUS user (which is
    // exactly why CallSignaling's own self-guards, keyed on that frozen id, let a
    // foreign-account invite through). Drop — and dismiss any native CallKit
    // surface for — an invite that is either:
    //   • authored BY the active user: the caller's own outgoing call echoed back
    //     onto the callee topic this device is still subscribed to ("ringing
    //     yourself"); or
    //   • handled by a CallManager that does NOT belong to the active identity: a
    //     stale instance from a previous account that was never disposed.
    // Fail open when the active id is unknown (boot) so a real call is never lost.
    const activeUserId = authStore.getState().userId;
    if (activeUserId && (payload.callerId === activeUserId || this.getUserId() !== activeUserId)) {
      console.warn(
        `[CallManager] Incoming invite dropped — not for active identity (caller=${payload.callerId} manager=${this.getUserId()} active=${activeUserId} callId=${callTag(payload.callId)})`,
      );
      getCallKeepService().reportCallEnded(payload.callId, CallEndReason.CANCELLED);
      return { busy: false, dropped: true };
    }
    // A ring into a mesh call: seated from the push alone, never as
    // a 1:1 invite (no session, no offer: the added person offers once joined).
    if (payload.callKind === "mesh") {
      if (this.isStaleInvite(payload)) return { busy: false, dropped: true };
      return this.mesh.ringFromPush(payload);
    }

    // Ghost-ring guards (Bug A) — ordered so we NEVER ring for a dead call even
    // if we're also busy, and a dropped invite emits no busy/ring noise.
    // (1) cancelled-callId (clock-independent, primary): the caller already
    //     sent end/cancel for this callId — even if that arrived before this
    //     invite (signaling reorder). (2) staleness (clock-dependent backstop):
    //     the invite is older than the ring window, so it can't still be
    //     ringing on the caller side (covers cold-start where the map is empty).
    //
    // A call THIS device declined is a third thing: see dropGuard.
    const dropped = this.dropGuard(payload, "arrival");
    if (dropped) return dropped;

    // Reconcile a second invite for the SAME callId. The VoIP push creates the
    // call WITHOUT the SDP offer (a push cannot carry it); the WS signaling
    // invite carrying the offer then arrives here. It must NOT be treated as
    // "busy" and dropped — that loses the offer, and the accept side can never
    // createAnswer (perfect-negotiation). Merge the offer onto the existing
    // call; if the user already accepted and the answer was deferred, drive it.
    const existing = this.currentCall;
    if (existing && existing.callId === payload.callId) {
      if (payload.callerId !== existing.callerId) {
        // Same id, different caller: not this call's invite. The seated call's
        // caller is the one the push (or the first invite) attested; an invite
        // from anyone else under that id must never supply its offer.
        return { busy: false, dropped: true };
      }
      const ext = existing as Call & { _pendingOffer?: string; _answerPending?: boolean };
      if (payload.sdpOffer && !ext._pendingOffer) {
        ext._pendingOffer = payload.sdpOffer;
        if (ext._answerPending) {
          await this.p2pHandler.completeDeferredAnswer(payload.sdpOffer);
        }
      }
      return { busy: false, call: existing };
    }

    if (this.isInCall()) {
      // Refused, and said so: this returned without a trace, so a
      // device that refused every call after some earlier one was never
      // cleared looked, in its own log, like a device no call ever reached.
      logger.info("call.incoming_refused_busy", {
        incomingCallId: payload.callId,
        heldCallId: this.currentCall?.callId ?? null,
        heldState: this.currentCall?.state ?? null,
      });
      // The native surface for this invite may already be ringing (a VoIP
      // push shows CallKit before this runs; Android posts its notification
      // when backgrounded). The caller is told busy, so nothing may keep
      // ringing here for a call that will never be seated — the dropped
      // branches above already do the same.
      getCallKeepService().reportCallEnded(payload.callId, CallEndReason.BUSY);
      return { busy: true };
    }

    // A concurrent invocation for the SAME callId is already mid-seat (the WS
    // invite + the ntfy push both converge here ~130ms apart, and the await
    // resolveUserProfile below opens a TOCTOU window where both would seat the
    // call → double RINGING + double notification). Claim the id synchronously
    // (single-threaded JS makes has()+add() atomic vs the other microtask) so the
    // redelivery seats nothing. Its offer is kept for the seat: no
    // retransmit comes any more (a ring is one stored deposit), so an offer dropped
    // here was the call's only one. MUTATION: dropped — the push-seated call has no
    // offer, and its answer never goes.
    if (this.seatingCallIds.has(payload.callId)) {
      if (payload.sdpOffer && !this.offersWhileSeating.has(payload.callId)) {
        this.offersWhileSeating.set(payload.callId, payload.sdpOffer);
      }
      logger.info("call.incoming_while_seating", {
        callId: payload.callId,
        offer: payload.sdpOffer ? "kept" : "none",
      });
      return { busy: false };
    }
    this.seatingCallIds.add(payload.callId);

    try {
      const callerProfile = await this.resolveUserProfile(payload.callerId);
      // The lookup is the one wait between the guards above and the seat: a
      // decline, cancel or end that landed during it must not seat a RINGING
      // call that nothing will ever end. Same branch, same answer.
      const lateDrop = this.dropGuard(payload, "mid_seat");
      if (lateDrop) return lateDrop;
      const calleeId = this.getUserId();

      // THE NAME THIS DEVICE HOLDS FOR THE CALLER WINS. The invite's and the
      // push's `callerName` is not the caller's profile — since profiles are encrypted the push
      // can say only "Someone" — while the local row, decrypted with
      // the key the caller granted, is. The push's word is kept only when nothing is known here.
      const callerName = callerProfile.displayName ?? payload.callerName;
      // A ring the iPhone reported as "Incoming call" before its first unlock is this call
      // (its `r_hash`): it takes the call's id and the caller's name.
      const rHash = (payload as CallInvitePayload & { rHash?: string }).rHash;
      if (rHash) {
        getCallKeepService().adoptLockedRing(
          rHash,
          payload.callId,
          payload.callerId,
          callerName ?? "Incoming call",
        );
      }
      if (callerProfile.displayName && callerProfile.displayName !== payload.callerName) {
        // A VoIP push may already have shown CallKit with the push's text: put the name the
        // device knows on it (iOS; Android's notification is posted once per call by the
        // native side and has no update, so it keeps the push's text).
        getCallKeepService().updateDisplay(payload.callId, callerProfile.displayName);
      }

      const participants = new Map<string, CallParticipant>();
      participants.set(payload.callerId, {
        userId: payload.callerId,
        displayName: callerName,
        avatarUrl: payload.callerAvatar ?? callerProfile.avatarUrl,
        avatarEncryptionKey: callerProfile.avatarEncryptionKey,
        isUserAvatar: callerProfile.isUserAvatar,
        role: CallParticipantRole.HOST,
        connectionState: ParticipantConnectionState.CONNECTING,
        isAudioMuted: false,
        // Honest video state: OFF until the caller's live video track arrives
        // (track:added) or an explicit media_state proves it. Not yet connected
        // at invite-processing time, so we don't have their frame.
        isVideoEnabled: false,
        isScreenSharing: false,
        isSpeaking: false,
        audioLevel: 0,
        joinedAt: Date.now(),
      });
      participants.set(calleeId, {
        userId: calleeId,
        displayName: this.getDisplayName(),
        avatarUrl: this.getAvatarUrl(),
        role: CallParticipantRole.PARTICIPANT,
        connectionState: ParticipantConnectionState.CONNECTING,
        isAudioMuted: false,
        isVideoEnabled: payload.callType === CallType.VIDEO,
        isScreenSharing: false,
        isSpeaking: false,
        audioLevel: 0,
        joinedAt: Date.now(),
      });

      const call = this.createCallObject({
        callId: payload.callId,
        conversationId: payload.conversationId,
        callType: payload.callType,
        direction: CallDirection.INCOMING,
        callerId: payload.callerId,
        calleeId,
        isGroupCall: payload.isGroupCall,
        participants,
      });

      // Store the WebRTC offer for the accept-side answer flow. Tagged as
      // _pendingOffer because the offer-handling code reads it back later;
      // not part of the public Call interface (signaling-internal detail).
      (call as Call & { _pendingOffer?: string })._pendingOffer =
        payload.sdpOffer || this.offersWhileSeating.get(payload.callId);

      this.setCurrentCall(call);
      this.updateCallState(CallState.RINGING);
      logRingSeen(via, payload.timestamp, "p2p");
      // Android: grant the call UI permission to show OVER the keyguard for the
      // locked-device full-screen-intent flow. MUST be here (the converged
      // incoming entry), NOT only on the notification-accept path — a warm,
      // locked device seats the call via the live WS and otherwise kept the
      // existing MainActivity behind the keyguard (runtime showWhenLocked was
      // left false by the previous call's end). iOS no-op. Cleared on call end.
      // ISOLATED: this is a non-critical native UI hint — it must NEVER be able
      // to abort seating/answering the call (a throw here once aborted the seat,
      // so accept reopened the ringing screen).
      try {
        getCallKeepService().setShowWhenLocked(true);
      } catch (err) {
        console.warn("[CallManager] setShowWhenLocked(true) failed (non-fatal):", err);
      }
      this.startRingTimeout();
      this.emit("call:incoming", payload);
      return { busy: false, call };
    } finally {
      this.seatingCallIds.delete(payload.callId);
      this.offersWhileSeating.delete(payload.callId);
    }
  }

  /**
   * Why an invite must not ring here, or null when it may: the ghost-ring guards'
   * judgement alone. Pure — it records, logs and ends nothing — so a path that
   * would PRESENT a ring (the iPhone's VoIP replay at sign-in or foreground
   * catch-up) asks it first and shows CallKit only for a live ring (a ring that had ended while the account was signed out flashed on
   * CallKit at sign-in, shown first and judged after). A group call's ring is
   * judged by its age alone: it keeps its id across re-invitations, so an end
   * remembered for that id says nothing of a newer ring.
   */
  judgeInvite(payload: CallInvitePayload): "declined_here" | "cancelled" | "stale" | null {
    if (payload.callKind !== "mesh") {
      // MUTATION: the notification's decline held 60 s only — its ring, opened later, is missed.
      if (this.wasCallIdDeclined(payload.callId) || this.notificationDeclined.has(payload.callId)) {
        return "declined_here";
      }
      if (this.wasCallIdCancelled(payload.callId)) return "cancelled";
    }
    return this.isStaleInvite(payload) ? "stale" : null;
  }

  /**
   * The ghost-ring guards, as the answer processIncomingInvite gives when one
   * holds, or null. Run on arrival and again after the caller's profile is
   * looked up (`when`), because a decline can land in between.
   *
   * A call THIS device declined is told apart from one the caller cancelled: the
   * caller does not know yet (a retransmit, or the sealed invite opened only
   * now), so the drop is flagged `declined` and answered with the decline —
   * never left to ring out to NO_ANSWER. The log tells them apart too.
   */
  private dropGuard(
    payload: CallInvitePayload,
    when: "arrival" | "mid_seat",
  ): { busy: false; dropped: true; declined?: true } | null {
    const reason = this.judgeInvite(payload);
    if (reason === null) return null;
    const declined = reason === "declined_here";
    logger.info("call.incoming_dropped", { callId: payload.callId, reason, when });
    // A ring that rang here (its push) and was over before it was seated — opened too late or cancelled first — is a missed call on THIS device: its own row,
    // the only one. A decline is the declining device's own row, written there.
    // Not a ring another device of this account answered or declined: its word can come before
    // the invite (a quiet wake's pull), and that call was answered or declined, not missed.
    // MUTATION: the word not read — a call answered on the other phone is kept here as missed.
    if (
      !declined &&
      payload.callKind !== "mesh" &&
      payload.conversationId !== "" &&
      this.ownWordOf(payload.callId) === null
    ) {
      void this.recordUnseatedMissed(payload);
    }
    // The native CallKit UI may already be ringing (VoIP push displays it
    // BEFORE this runs, and the foreground path presents it too) — dismiss it
    // so the phone doesn't keep ringing for a dead call. Idempotent: no-op
    // when there is no native call for this callId (Android / no-CallKit).
    getCallKeepService().reportCallEnded(
      payload.callId,
      declined ? CallEndReason.DECLINED : CallEndReason.CANCELLED,
    );
    return declined
      ? { busy: false, dropped: true, declined: true }
      : { busy: false, dropped: true };
  }

  /** The local MISSED row of a ring that was over before it was seated here (see `dropGuard`). */
  private async recordUnseatedMissed(payload: CallInvitePayload): Promise<void> {
    const infra = tryGetLocalFirstInfra();
    if (!infra) return;
    // Before the write: a word that comes while it runs still finds it.
    this.rememberCallId(this.missedHereCallIds, payload.callId);
    try {
      const at = new Date(payload.timestamp || Date.now()).toISOString();
      const recorded = await recordCallLocal(
        {
          callId: payload.callId,
          conversationId: payload.conversationId,
          callType: payload.callType === CallType.VIDEO ? "VIDEO" : "AUDIO",
          initiatorUserId: payload.callerId,
          participants: [payload.callerId, this.config.userId],
          startedAt: at,
          endedAt: at,
          durationSeconds: 0,
          status: "MISSED",
          seenAt: null,
        },
        {
          db: infra.db,
          callHistoryRepo: infra.callHistoryRepo,
          conversationRepo: infra.conversationRepo,
        },
      );
      // Not for a call another device of the account already saw (`calls.seen`, written seen).
      // A ring learned of after it was over: its notice waits for the mailbox read that may bring
      // a sibling's `calls.seen`, the row stays as written.
      // MUTATION: posted at once — the notice of a call seen on a sibling flashes on this one.
      // The app may be behind (a late ring is often what woke it): iOS time is held while the
      // notice waits, or the app is suspended inside the wait and the call goes untold.
      // MUTATION: not held — a ring learned in the background is told only at the next open.
      if (recorded.noticeOwed) {
        holdBackgroundTimeUntil(
          "missed-call-notice",
          infra.noticeLateMissedCall({ callId: payload.callId, callerName: payload.callerName }),
          { callId: payload.callId },
        );
      }
    } catch (err) {
      logger.warn("call.history_missed_failed", {
        error: err instanceof Error ? err.name : "unknown",
      });
    }
  }

  /**
   * Record that an end/cancel/timeout was seen for `callId` (Bug A). Called
   * UNCONDITIONALLY from the signaling end/cancel/timeout handlers — even when
   * no current call matches — so a cancel that races ahead of the invite can
   * still suppress the ring. Bounded by TTL (pruned on write) + a hard cap
   * (evict oldest, since Map preserves insertion order) so a flood can't grow
   * it without limit.
   */
  markCallIdCancelled(callId: string): void {
    this.rememberCallId(this.recentlyCancelledCallIds, callId);
  }

  /**
   * A ring declined on Android's notification, held by its ledger: declined here for as long as
   * this manager lives (a call id never comes back), not the 60 s of a remembered id. Bounded at
   * `MAX_NOTIFICATION_DECLINES`, the oldest let go first.
   */
  holdNotificationDecline(callId: string): void {
    this.markCallIdDeclined(callId);
    this.notificationDeclined.delete(callId);
    this.notificationDeclined.add(callId);
    while (this.notificationDeclined.size > MAX_NOTIFICATION_DECLINES) {
      const oldest = this.notificationDeclined.values().next().value;
      if (oldest === undefined) break;
      this.notificationDeclined.delete(oldest);
    }
  }

  /**
   * Judge no invite or group ring before `marking` (the notification's declines, read at the seat)
   * settles. Never rejects: a read that failed is said, and the judging goes on.
   */
  judgeAfterNotificationDeclines(marking: Promise<void>): void {
    // Bounded: a native read that never answers must not hold every invite.
    // MUTATION: unbounded — a hung read leaves every call unanswerable.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>(resolve => {
      timer = setTimeout(() => {
        logger.warn("call.notification_declines_late", { boundMs: NOTIFICATION_DECLINES_BOUND_MS });
        resolve();
      }, NOTIFICATION_DECLINES_BOUND_MS);
    });
    const settled: Promise<void> = Promise.race([marking.finally(() => clearTimeout(timer)), late])
      .catch((err: unknown) =>
        logger.warn("call.notification_declines_unread", {
          error: err instanceof Error ? err.name : "unknown",
        }),
      )
      .then(() => {
        if (this.notificationDeclines === settled) this.notificationDeclines = null;
      });
    this.notificationDeclines = settled;
  }

  /**
   * Record that this device declined `callId` and the server took the decline. Also cancelled: a declined call never rings here again.
   */
  markCallIdDeclined(callId: string): void {
    this.markCallIdCancelled(callId);
    this.rememberCallId(this.recentlyDeclinedCallIds, callId);
  }

  private rememberCallId(into: Map<string, number>, callId: string): void {
    const now = Date.now();
    // Prune expired entries. Collect-then-delete (rather than delete-in-loop) —
    // both are safe for a Map, but the snapshot form is unambiguous.
    const expired: string[] = [];
    for (const [id, expiry] of into) {
      if (expiry <= now) expired.push(id);
    }
    for (const id of expired) into.delete(id);
    into.set(callId, now + CANCELLED_CALLID_TTL_MS);
    while (into.size > MAX_CANCELLED_CALLIDS) {
      const oldest = into.keys().next().value;
      if (oldest === undefined) break;
      into.delete(oldest);
    }
  }

  /** True if `callId` had a non-expired end/cancel recorded (prune-on-read). */
  private wasCallIdCancelled(callId: string): boolean {
    return this.isRemembered(this.recentlyCancelledCallIds, callId);
  }

  /** True if this device declined `callId` and the server took it (prune-on-read). */
  private wasCallIdDeclined(callId: string): boolean {
    return this.isRemembered(this.recentlyDeclinedCallIds, callId);
  }

  private isRemembered(from: Map<string, number>, callId: string): boolean {
    const expiry = from.get(callId);
    if (expiry === undefined) return false;
    if (expiry <= Date.now()) {
      from.delete(callId);
      return false;
    }
    return true;
  }

  /**
   * True if the ring's caller-stamped start is older than STALE_INVITE_MS, or
   * further in the future than the same bound (a stamp from the future would otherwise never go
   * stale). Clock-dependent
   * (the caller's wall clock) → generous threshold; the cancelled-callId guard
   * is the authoritative fix. No timestamp → not stale.
   */
  private isStaleInvite(payload: CallInvitePayload): boolean {
    return isStaleInviteAt(payload.timestamp, Date.now());
  }

  /**
   * The person can be rung from here: they handed this account a ring key. Throws
   * `RING_KEY_MISSING` before the camera, the connection or the offer is made. Ringable, their
   * door is read at once, not awaited (`CallSignaling.warmLink`): the ring finds it read once the
   * offer is made. No key is claimed before the ring.
   */
  async requireRingable(callId: string, calleeId: string): Promise<void> {
    await getLocalFirstInfra().callDoors.requireRingKey(calleeId);
    this.signaling?.warmLink(callId, calleeId);
  }

  // ===========================================================================
  // Outgoing Calls (delegates to handlers)
  // ===========================================================================

  /**
   * Start a 1:1 call. Single flight (two taps 0.3 s apart on the Seeker
   * started two calls — `IDLE -> CALLING` twice — because each start awaited its block checks
   * and profile reads before either painted the call). While a start is being placed, a start
   * for the SAME person is that start (the same promise, the same call); one for anyone else is
   * refused `CALL_START_IN_PROGRESS`. While a call is live, a start for the person it is with is
   * that call; anyone else is refused `CALL_ALREADY_ACTIVE`. Nothing a refused start asked for
   * is made: no call, no paint, no ring.
   */
  async initiateCall(conversationId: string, calleeId: string, callType: CallType): Promise<Call> {
    const starting = this.outgoingStart;
    if (starting) {
      if (starting.calleeId === calleeId) {
        logger.info("call.start_joined", { reason: "starting" });
        return starting.promise;
      }
      throw new CallStartRefusedError("CALL_START_IN_PROGRESS");
    }
    const current = this.currentCall;
    if (current && this.isInCall()) {
      if (!current.isGroupCall && !current.mesh && this.peerOf(current) === calleeId) {
        logger.info("call.start_joined", { reason: "live", callId: current.callId });
        return current;
      }
      throw new CallStartRefusedError("CALL_ALREADY_ACTIVE");
    }
    // No tier limits a call's minutes (Free has no monthly
    // call-minutes limit), here or at `call-start`.
    // MUTATION: no single flight — a second tap during the first's block checks starts a second call.
    const promise = this.p2pHandler.initiateCall(conversationId, calleeId, callType);
    const entry = { calleeId, promise };
    this.outgoingStart = entry;
    try {
      return await promise;
    } finally {
      if (this.outgoingStart === entry) this.outgoingStart = null;
    }
  }

  /** The other party of a 1:1 call. */
  private peerOf(call: Call): string {
    return call.direction === CallDirection.OUTGOING ? (call.calleeId ?? "") : call.callerId;
  }

  /** Start a Space in a group: the server checks the role and the tier. */
  async initiateGroupCall(conversationId: string): Promise<Call> {
    return this.groupHandler.initiateGroupCall(conversationId);
  }

  /** The Space use cases' dependencies, resolved now. */
  getSpaceDeps(): SpaceDeps {
    return this.config.spaces();
  }

  /**
   * A `space.*` event about the Space this device may be in (recorded by the
   * apply handler, acted on after the batch). Anything about another Space, or
   * none, is not this device's business.
   */
  async onSpaceIntent(intent: SpaceIntent): Promise<void> {
    const call = this.currentCall;
    if (!call || !call.isGroupCall || call.callId !== intent.spaceId) return;
    switch (intent.kind) {
      case "ended":
        // The server's record: nobody here tells anybody (fromServer).
        await this.endCallInternal(CallEndReason.REMOTE_HANGUP, { fromServer: true });
        return;
      case "removed":
        this.emit("call:space_notice", {
          kind: "removed",
          spaceId: intent.spaceId,
          byUserId: intent.byUserId,
        });
        // Every seat of this user is already freed by the server.
        await this.endCallInternal(CallEndReason.REMOVED_FROM_SPACE, { fromServer: true });
        return;
      case "muted":
        if (!call.isLocalAudioMuted) {
          this.toggleMute();
          this.emit("call:state_changed", { call, previousState: call.state });
        }
        this.emit("call:space_notice", {
          kind: "muted",
          spaceId: intent.spaceId,
          byUserId: intent.byUserId,
        });
        return;
      case "unmuted":
        // Said, and nothing opens: the microphone is the person's to open,
        // and only on the stage does the SFU forward it.
        this.emit("call:space_notice", {
          kind: "unmuted",
          spaceId: intent.spaceId,
          byUserId: intent.byUserId,
        });
        return;
      case "camera_off":
        // A moderator's decision, held at the SFU: the camera closes here and
        // stays closed (the screen locks its button while the decision stands).
        if (call.isLocalVideoEnabled) {
          this.toggleVideo();
          this.emit("call:state_changed", { call, previousState: call.state });
        }
        this.emit("call:space_notice", {
          kind: "camera_off",
          spaceId: intent.spaceId,
          byUserId: intent.byUserId,
        });
        return;
      case "camera_freed":
        // Said, and nothing opens: the camera is the person's to open, and only
        // on the stage does the SFU forward it.
        this.emit("call:space_notice", {
          kind: "camera_freed",
          spaceId: intent.spaceId,
          byUserId: intent.byUserId,
        });
        return;
      case "unstaged":
        // Off the stage, nothing of this device is heard or seen: both close,
        // here, whatever the screen was showing.
        if (!call.isLocalAudioMuted) this.toggleMute();
        if (call.isLocalVideoEnabled) this.toggleVideo();
        this.emit("call:state_changed", { call, previousState: call.state });
        this.emit("call:space_notice", {
          kind: "unstaged",
          spaceId: intent.spaceId,
          byUserId: intent.byUserId,
        });
        return;
    }
  }

  /**
   * React in the Space this device is in. Shown here at once and sent to every
   * member, sealed like any group frame; a moment, never stored.
   */
  sendReaction(emoji: string): void {
    const call = this.currentCall;
    if (!call?.isGroupCall || !(SPACE_REACTIONS as readonly string[]).includes(emoji)) return;
    const payload: ReactionPayload = {
      callId: call.callId,
      conversationId: call.conversationId,
      userId: this.config.userId,
      emoji,
      timestamp: Date.now(),
    };
    this.emit("call:reaction", payload);
    sendBestEffort("reaction", this.signaling?.sendReaction(payload));
  }

  /**
   * End the Space this device is in, for everyone (its host, or an OWNER/ADMIN
   * of the group — the server decides). The call here ends once the server has
   * ended the Space; a refusal is thrown and the call goes on.
   */
  async endSpaceForEveryone(): Promise<void> {
    const call = this.currentCall;
    if (!call || !call.isGroupCall) return;
    await endSpace({ spaceId: call.callId }, this.getSpaceDeps());
    if (this.currentCall?.callId !== call.callId) return;
    await this.endCallInternal(CallEndReason.LOCAL_HANGUP, { fromServer: true });
  }

  // ===========================================================================
  // Incoming Calls (delegates to handlers)
  // ===========================================================================

  /** The callee's request for an offer outstanding now (see P2PCallHandler). */
  pendingOfferRequest(): object | null {
    return this.p2pHandler.pendingOfferRequest();
  }

  /** The caller's offer was answered: the request that was out for it is done. */
  offerArrived(asked: object | null): void {
    this.p2pHandler.offerArrived(asked);
  }

  /** A 1:1 call this device answered is still being invited: answer again. */
  resendAnswer(callId: string): Promise<void> {
    return this.p2pHandler.resendAnswer(callId);
  }

  /**
   * Answer the ringing call — once. The notification's Answer and the in-app
   * incoming screen are two ways to answer the same call, and both can be used
   * before the first has finished (the notification's accept waits on
   * the app coming to the front, the in-app screen appears meanwhile). Two
   * accepts ran two answers against one peer connection. A second request for
   * the call being answered joins the first.
   */
  acceptCall(callId: string): Promise<void> {
    if (this.accepting?.callId === callId) return this.accepting.promise;
    if (!this.currentCall || this.currentCall.callId !== callId) {
      return Promise.reject(new Error("No matching incoming call to accept"));
    }
    if (this.currentCall.isGroupCall) {
      // A Space never rings: it is joined (joinGroupCallById), so there is
      // nothing to accept — and joining twice would take a second seat.
      return Promise.reject(new Error("A Space is joined, not accepted"));
    }
    const call = this.currentCall;
    const accept = call.mesh ? this.acceptMesh(call) : this.p2pHandler.acceptCall(callId);
    const promise = accept.finally(() => {
      if (this.accepting?.promise === promise) this.accepting = null;
    });
    this.accepting = { callId, promise };
    return promise;
  }

  async rejectCall(callId: string, reason: CallEndReason = CallEndReason.REJECTED): Promise<void> {
    await this.reject(callId, reason);
  }

  /**
   * rejectCall, and a word on what becomes of the decline: it returns once the
   * call is over HERE, and `settled` resolves when the server and the caller
   * have been told (up to the request's timeout). Callers that must know — the
   * native surface keeps its own record of a decline only held in memory — wait
   * for it; the screen's Decline does not.
   */
  private async reject(
    callId: string,
    reason: CallEndReason,
  ): Promise<{ settled: Promise<NativeDeclineOutcome> }> {
    if (!this.currentCall || this.currentCall.callId !== callId) {
      throw new Error("No matching incoming call to reject");
    }
    if (this.currentCall.mesh) {
      // A mesh ring's decline is the server's record alone: no peer holds a
      // session with this device yet, and the adder hears it as party_left.
      this.clearRingTimeout();
      await this.mesh.decline(this.currentCall);
      // Queued in the outbox (durable); the native surface drives its delivery.
      return { settled: Promise.resolve("queued") };
    }

    this.clearRingTimeout();

    // Bind the E2EE context for a push-seated reject before the WS invite ran
    // setPeer — without it sendReject hits publishToCall's
    // no-context guard and throws, so the caller only learns via ring timeout
    // instead of an instant decline. Mirror of the accept-time binding in
    // P2PCallHandler.acceptCall. callerId is server-attested from the seated
    // call. 1:1 only — group calls don't reject.
    if (!this.currentCall.isGroupCall) {
      this.signaling?.setPeer(callId, this.currentCall.callerId);
    }

    const rejectPayload: CallRejectPayload = {
      callId,
      conversationId: this.currentCall.conversationId,
      rejecterId: this.config.userId,
      reason,
      timestamp: Date.now(),
    };

    const isDecline =
      !this.currentCall.isGroupCall &&
      (reason === CallEndReason.REJECTED || reason === CallEndReason.DECLINED);

    // A decline is the reject frame: stored through the caller's door.
    // A sibling that answered first has bound the call on the caller's side, and
    // the caller drops this device's reject as a frame from an unbound device.
    if (isDecline && this.config.hasInfra()) {
      const told = this.recordDecline(callId, rejectPayload);
      await this.endCallInternal(reason, { signals: told.then(() => undefined) });
      return { settled: told };
    }

    // No infra to send through (session recovery has it torn down): the decline
    // is held like an unseated one, to be sent when there is — it must not become
    // a local hang-up that tells nobody.
    if (isDecline) {
      this.holdForInfra(callId);
      await this.endCallInternal(reason, { signals: Promise.resolve() });
      return { settled: Promise.resolve("held") };
    }

    try {
      await this.signaling!.sendReject(rejectPayload);
    } catch (err) {
      // Local teardown must run regardless — a failed reject send (e.g.
      // encrypt failure, which now throws) must not leave THIS side
      // stuck RINGING with the ring timeout already cleared above. The
      // caller self-heals via its own ring timeout. Same invariant as
      // P2PCallHandler.rejectAndEnd.
      console.warn("[CallManager] sendReject failed (continuing teardown):", err);
    }
    await this.endCallInternal(reason);
    return { settled: Promise.resolve("ended") };
  }

  /** Hold the decline of `ring` of `callId` for a manager with infra to record (see nativeDecline). */
  private holdForInfra(callId: string, ring: NativeRing = DIRECT_RING): void {
    holdDecline(callId, this.config.userId, ring);
    watchInfraForHeldDeclines();
    logger.warn("call.decline_waiting_for_infra", { callId, ...ringFields(ring) });
  }

  /**
   * Take the decline of `callId` to the caller: a `call.reject` deposit through the
   * caller's door, sealed on the session the ring made. The id is marked declined first, so a
   * ring that opens later (a decline tapped on the push, before the ring deposit was pulled) is
   * answered with the decline as it opens (`answerDeclinedInvite`). With no frame to send yet
   * (`frame` absent: the ring is not opened here), the decline's local row is written and the
   * mailbox pulled now, so the ring opens and its reject goes: `queued`.
   */
  private async recordDecline(
    callId: string,
    frame?: CallRejectPayload,
  ): Promise<NativeDeclineOutcome> {
    this.markCallIdDeclined(callId);
    if (frame) {
      await this.tellCaller(frame);
      return "recorded";
    }
    const outcome = await queueDecline(callId, this.config.userId);
    if (outcome === "held") {
      watchInfraForHeldDeclines();
      return outcome;
    }
    // The ring this decline answers opens at this pull, and its reject is sent then.
    void tryGetLocalFirstInfra()
      ?.mailboxNotifications.pull()
      .catch((err: unknown) =>
        logger.warn("call.decline_pull_failed", {
          error: err instanceof Error ? err.name : "unknown",
        }),
      );
    return outcome;
  }

  /** The reject frame; a failure to send it is said, and never undoes the decline. */
  private async tellCaller(frame: CallRejectPayload): Promise<void> {
    try {
      await this.signaling?.sendReject(frame);
    } catch (err) {
      logFrameFailure(
        "call.decline_frame_failed",
        { callId: frame.callId, signal: "call.reject" },
        err,
      );
    }
  }

  /**
   * The user ended an incoming call that rings and was not answered, on the
   * phone's own call surface (CallKit, the notification's Decline): a decline,
   * whether or not the call is seated here. Says what became of it.
   *
   *  - Seated and still ringing: the decline of the call, with the server
   *    first and the reject frame after it (rejectCall).
   *  - Seated and no longer ringing — answered, or being answered — a hang-up.
   *  - Not seated here, or another call is: the push that rang the phone named
   *    the call and that is all the server needs (declineUnseated).
   *
   * `ring` is what the push said it was: a group ring is declined as
   * one (`group-call.decline` of that invitation) whether or not it is seated,
   * never tried as a 1:1 call first. A group call seated here under another
   * invitation is not this ring.
   */
  async declineFromNativeSurface(
    callId: string,
    ring: NativeRing = DIRECT_RING,
  ): Promise<NativeDeclineOutcome> {
    const call = this.currentCall;
    const sameRing = ring.kind === "direct" || call?.mesh?.ringId === ring.ringId;
    if (call?.callId === callId && sameRing) {
      if (isIncomingRinging(call) && !call.isGroupCall && this.accepting?.callId !== callId) {
        const { settled } = await this.reject(callId, CallEndReason.DECLINED);
        return settled;
      }
      await this.endCall();
      return "ended";
    }
    return this.declineUnseated(callId, ring);
  }

  /**
   * Decline a call this device holds no call object for: the native surface
   * rang for it and the user said no before the sealed invite was opened, or the
   * call is not the one seated now.
   *
   * It never rings here again (cancelled), the server takes the decline from the
   * call's id alone, and the caller's later invite is answered with it
   * (declined). The record must arrive: a direct request that fails is queued in
   * the outbox — and then the invite is answered too, the queued row being the
   * same request — and with no infra to carry either the decline is held for one.
   *
   * A group ring is the outbox's `group-call.decline` of its
   * invitation, held like any decline while there is no infra. Its call id is
   * not cancelled: the same group call may ring here again, as a new invitation.
   */
  async declineUnseated(
    callId: string,
    ring: NativeRing = DIRECT_RING,
  ): Promise<NativeDeclineOutcome> {
    if (ring.kind === "mesh") {
      if (!this.config.hasInfra()) {
        this.holdForInfra(callId, ring);
        return "held";
      }
      const outcome = await queueDecline(callId, this.config.userId, ring);
      if (outcome === "held") watchInfraForHeldDeclines();
      return outcome;
    }
    this.markCallIdCancelled(callId);
    if (!this.config.hasInfra()) {
      this.holdForInfra(callId);
      return "held";
    }
    return this.recordDecline(callId);
  }

  /**
   * Whether this device may answer `call`. Nothing on the server claims a
   * call: the CALLER decides — the first answer it reads binds the call to that device, and its
   * `call.taken` (stored, `r` phase end) ends the ring on every other device of this account,
   * one that answered a moment later included (it ends as answered elsewhere). So this device
   * always answers; the answer is what claims.
   */
  claimAnswer(_call: Call): Promise<boolean> {
    return Promise.resolve(true);
  }

  /**
   * The callee's side: another device of this account answered `callId` — the
   * caller's or a sibling's `call.taken`, or on Android the ring's end.
   *
   * Ends the call here if it is still ringing. If this device accepted too, it
   * keeps the call only if it is the device whose claim won (`answered_device_id`); the other
   * accepted, and would sit on "connecting" until its timeout. Not seated here
   * at all: marked cancelled, so a late invite cannot ring for it.
   */
  async answeredElsewhere(callId: string, answeredDeviceId: string | null): Promise<void> {
    const call = this.currentCall;
    // MUTATION: `call.callId` alone — a word naming the ring's native id leaves it sounding here.
    if (!call || !ringIsCall(call, callId)) {
      this.markCallIdCancelled(callId);
      // The word can come after the caller's ring end already stopped the ring here.
      this.noteTakenElsewhere(callId);
      return;
    }
    if (call.isGroupCall || call.direction !== CallDirection.INCOMING) return;
    if (call.state !== CallState.RINGING) {
      if (!answeredDeviceId || !this.signaling) return;
      const self = await this.signaling.selfDeviceId();
      if (self === answeredDeviceId || !this.isLive(call)) return;
    }
    this.markCallIdCancelled(callId);
    this.noteTakenElsewhere(callId);
    await this.endCallInternal(CallEndReason.ANSWERED_ELSEWHERE);
  }

  /**
   * The callee's side: another device of this account declined `callId`, by its
   * `call.ring-word`. A decline of the account: the ring ends here as declined elsewhere, kept
   * as a decline (seen), with nothing to the caller — the declining device told it. A call this
   * device answered, or is answering, is not ended by it (an answer here wins the race). Not
   * seated here at all: marked cancelled, so a late invite cannot ring for it.
   */
  async declinedElsewhere(callId: string): Promise<void> {
    this.markCallIdCancelled(callId);
    this.noteOwnWord(callId, "declined");
    const call = this.currentCall;
    // The same reading of the word's id as an answer's (`ringIsCall`).
    if (!call || !ringIsCall(call, callId) || !isIncomingRinging(call)) return;
    // MUTATION: the accept in flight not read — an answer here is ended by the sibling's decline.
    if (this.accepting?.callId === call.callId) return;
    // MUTATION: the end frames sent — the caller hears a second decline, or a hang-up, from here.
    await this.endCallInternal(CallEndReason.DECLINED_ELSEWHERE, { signals: Promise.resolve() });
  }

  /**
   * The account's own word for `callId` (`call.ring-word`, `ownRingWord.ts`), landed by a pull:
   * the ring here ends as the word says, and whatever waits for the word settles.
   */
  async ownWordArrived(callId: string, word: OwnRingWord): Promise<void> {
    if (word === "answered") await this.answeredElsewhere(callId, null);
    else await this.declinedElsewhere(callId);
  }

  /** Another device of this account answered `callId` (see `noteOwnWord`). */
  noteTakenElsewhere(callId: string): void {
    this.noteOwnWord(callId, "answered");
  }

  /**
   * What another device of this account did with `callId`, as far as this device heard, or
   * null. An answer wins over a decline: a sibling that declined a moment after another answered
   * (its decline reached the caller too late) did not end the call.
   */
  private ownWordOf(callId: string): OwnRingWord | null {
    if (this.isRemembered(this.takenElsewhereCallIds, callId)) return "answered";
    if (this.isRemembered(this.declinedElsewhereCallIds, callId)) return "declined";
    return null;
  }

  /**
   * Another device of this account answered or declined `callId`, whatever this device holds of
   * it. A ring the caller's ring end stopped here a moment ago is kept as what the word says, not
   * missed: one still waiting for the word settles with it (its deferred notice takes the row
   * back, or keeps it as a decline); one already kept as missed here (the wait over, or a ring
   * over before it was seated) has its unseen MISSED row taken back or kept as a decline now, and
   * its notice goes. The word is best effort and can come late.
   */
  noteOwnWord(callId: string, word: OwnRingWord): void {
    this.rememberCallId(
      word === "answered" ? this.takenElsewhereCallIds : this.declinedElsewhereCallIds,
      callId,
    );
    const pending = this.unsettledRingEnds.get(callId);
    if (pending) {
      pending.settle();
      return;
    }
    // MUTATION: nothing after settlement — a late word leaves the missed row and its notice.
    if (this.isRemembered(this.missedHereCallIds, callId)) {
      this.missedHereCallIds.delete(callId);
      const said = this.ownWordOf(callId);
      void import("@/calling/services/CallHistoryService")
        .then(({ retractMissedRing, declineMissedRing }) =>
          // MUTATION: retracted for a decline — a call declined on the other phone leaves no row.
          said === "declined" ? declineMissedRing(callId) : retractMissedRing(callId),
        )
        .catch((err: unknown) =>
          logger.warn("call.missed_retract_failed", {
            error: err instanceof Error ? err.name : "unknown",
          }),
        );
    }
  }

  /**
   * A ring's end from its push (the ring's `r`, phase end; Android's `ring.end`, the iPhone's),
   * already judged by the native-surface service: it names this call and its caller, or is
   * the account's own seal. Only a call still ringing here is ended by one: a call this device
   * answered is not (a sibling's word racing this device's answer).
   *
   *  - `own`: the seal is under the account's own ring key, which carries only `call.taken`
   *    between its devices: another device answered. Nothing of it is kept here.
   *  - the caller's seal: a cancel, or the caller's ring end once another device of this account
   *    answered or declined — one seal for all. The ring stops now and is kept as missed now (the
   *    OS may suspend the app at any moment after); only its notice waits for the account's word
   *    (`call.ring-word`), at most RING_END_WORD_MS, and the word takes the row back (answered)
   *    or keeps it as a decline (declined).
   *
   * Never LOCAL_HANGUP: nobody hung up here, and a ring this device never answered is not ended
   * by this device's word — it tells the caller nothing (a call answered on
   * the other phone was kept as missed on the Pixel, with a missed-call notice).
   */
  async ringEndedFromPush(callId: string, own: boolean): Promise<void> {
    if (own) {
      await this.answeredElsewhere(callId, null);
      return;
    }
    this.markCallIdCancelled(callId);
    const call = this.currentCall;
    if (!call || nativeCallIdOf(call) !== callId || !isIncomingRinging(call)) return;
    // The account's word came first.
    const said = this.ownWordOf(callId);
    if (said === "answered") {
      await this.endCallInternal(CallEndReason.ANSWERED_ELSEWHERE);
      return;
    }
    if (said === "declined") {
      // MUTATION: CANCELLED — a call declined on the other phone is kept here as missed.
      await this.endCallInternal(CallEndReason.DECLINED_ELSEWHERE, { signals: Promise.resolve() });
      return;
    }
    this.awaitRingEndWord(call.callId);
    await this.endCallInternal(CallEndReason.CANCELLED, { signals: Promise.resolve() });
  }

  /**
   * The caller's ring end over a live session (`call.cancel`, opened here): the same fact as its
   * push (`ringEndedFromPush`, the caller's seal) — a cancel, or another device of this account
   * answered or declined — so it waits for the account's word the same way. Anything but a ring
   * sounding here ends as before, CANCELLED.
   * MUTATION: CANCELLED at once — a call declined on the other phone posts a notice here when the
   * caller's end comes over the socket.
   */
  async ringEndedByCaller(callId: string): Promise<void> {
    const call = this.currentCall;
    if (!call || call.callId !== callId) return;
    if (isIncomingRinging(call) && this.accepting?.callId !== call.callId) {
      await this.ringEndedFromPush(nativeCallIdOf(call), false);
      return;
    }
    await this.endCallInternal(CallEndReason.CANCELLED);
  }

  /**
   * The native surface ended the call it holds (iOS CallKit's End on a call answered here; any
   * end it reports without saying who ended it). The user's hang-up when this device had
   * answered, or is answering: CallKit's Answer then End while `acceptCall` is still under way
   * leaves the call RINGING, and that End is this user's, so the caller is told. A ring it never
   * answered was ended by the other side (the user's own Decline is routed apart,
   * `declineFromNativeSurface`), so it is the caller's ring end.
   */
  /**
   * Android: the app was swiped away from Recents during the call (its media service heard it).
   * The call ends as the user's hang-up: a group call's leave and frames go (owed when the
   * network is down), a 1:1 call's end frames go. A call still ringing here is left to its ring.
   * MUTATION: ignored — the call runs on headless, the microphone open, until the others give up.
   */
  async endedByTaskRemoval(): Promise<void> {
    const call = this.currentCall;
    if (!call || !this.isLive(call) || isIncomingRinging(call)) return;
    logger.info("call.ended_by_task_removal", { kind: callKind(call) });
    await this.endCall();
  }

  /**
   * Android: the system's call stack ended the call it held for `key` (a phone call answered or
   * resumed over it, a headset's or a car's hang-up). The AnChat call ends as this user's
   * hang-up, also while its answer is still under way. Any other key is an earlier call's.
   */
  async endedBySystem(key: string): Promise<void> {
    const call = this.currentCall;
    if (!call || nativeCallIdOf(call) !== key || !this.isLive(call)) return;
    logger.info("call.ended_by_system", { kind: callKind(call) });
    await this.endCall();
  }

  /**
   * The system's call screen (CallKit, the lock screen), a car, a watch or earbuds muted or
   * unmuted the call the system holds for `key`. It sets the call's state, never flips it: when
   * it differs, the microphone, the other side and the screen follow. Nothing is reported back
   * to the system, which already has it.
   */
  systemMuted(key: string, muted: boolean): void {
    const call = this.currentCall;
    if (!call || nativeCallIdOf(call) !== key || !this.isLive(call)) return;
    if (call.isLocalAudioMuted === muted) return;
    if (!this.sfuClient && !this.webrtcManager) return;
    // In a Space an unmute meets the same hold as the Space screen's button.
    if (!muted && callKind(call) === "space") {
      void this.systemUnmuteSpace(call);
      return;
    }
    logger.info("call.system_mute", { muted });
    this.applyLocalMute(call, muted, "system");
    this.emit("call:state_changed", { call, previousState: call.state });
  }

  /**
   * An unmute from the system's call screen in a Space: opened only where the Space
   * screen's button would open it (spaceMicrophoneHold). Held, the microphone stays closed
   * and the system's call screen is told muted again, so it shows what the call is.
   */
  private async systemUnmuteSpace(call: Call): Promise<void> {
    const repo = this.getSpaceDeps().spaceRepo;
    const self = this.config.userId;
    const [row, people, muted] = await Promise.all([
      repo.findById(call.callId),
      repo.listPeople(call.callId, { fresh: true }),
      repo.listMuted(call.callId, { fresh: true }),
    ]);
    // The call may have ended, another begun, or the mute changed while the Space was read.
    if (this.currentCall !== call || !this.isLive(call) || !call.isLocalAudioMuted) return;
    const hold = spaceMicrophoneHold({
      isHost: (row?.host_user_id ?? call.callerId) === self,
      onStage: people.some(p => p.user_id === self && p.on_stage_at !== null),
      moderatorMuted: muted.includes(self),
    });
    if (hold) {
      logger.info("call.system_unmute_held", { why: hold });
      this.emit("call:local_mute", { call, muted: true });
      return;
    }
    logger.info("call.system_mute", { muted: false });
    this.applyLocalMute(call, false, "system");
    this.emit("call:state_changed", { call, previousState: call.state });
  }

  async endedOnNativeSurface(callId: string): Promise<void> {
    const call = this.currentCall;
    if (!call || nativeCallIdOf(call) !== callId) return;
    // MUTATION: the accept in flight not read — answered then hung up here ends CANCELLED, the
    // caller rings out and this device keeps a missed call with its notice.
    if (isIncomingRinging(call) && this.accepting?.callId !== call.callId) {
      // MUTATION: endCall() — a ring the caller ended is kept as hung up here, and tells the caller.
      await this.ringEndedFromPush(callId, false);
      return;
    }
    await this.endCall();
  }

  /**
   * The account's word for a ring the caller's ring end stopped here: answers what another device
   * of this account did with it ("answered" or "declined"), once it came, or null once
   * RING_END_WORD_MS passed or the manager was reset. Null itself when `callId` waits for no word
   * (any other end). Read by the history writer, whose missed-call notice waits on it and whose
   * row it takes back or keeps as a decline.
   */
  ringEndWord(callId: string): Promise<OwnRingWord | null> | null {
    return this.unsettledRingEnds.get(callId)?.word ?? null;
  }

  private awaitRingEndWord(callId: string): void {
    let settle!: () => void;
    const word = new Promise<OwnRingWord | null>(resolve => {
      settle = () => {
        clearTimeout(timer);
        // Gone at settlement, read or not: no entry outlives its window.
        if (this.unsettledRingEnds.get(callId)?.word === word)
          this.unsettledRingEnds.delete(callId);
        // MUTATION: null — the call answered or declined on the other phone is kept as missed here.
        resolve(this.ownWordOf(callId));
      };
    });
    const timer = setTimeout(settle, RING_END_WORD_MS);
    this.unsettledRingEnds.set(callId, { settle, word });
    // Kept as missed now (by the history writer): a late word takes it back.
    this.rememberCallId(this.missedHereCallIds, callId);
    // The word rides the mailbox with a quiet wake, which iOS may hold back for minutes: pulled
    // now, so it lands inside the window (one pull at a time; not beside a push wake's own).
    // MUTATION: no pull — on a throttled iPhone the word lands after the window, and a call
    //   declined on the other phone posts a missed-call notice here.
    try {
      tryGetLocalFirstInfra()?.mailboxNotifications.pullForRingWord();
    } catch (err) {
      logger.warn("call.ring_word_pull_failed", {
        error: err instanceof Error ? err.name : "unknown",
      });
    }
  }

  /**
   * This user's membership of `conversationId` ended (participant.removed-self,
   * by sync: they left the group on any device, or were removed from it), and
   * the Space this device sits in runs in that group: the call is over here. signaling-relay stopped delivering the room's frames to
   * this account at the same commit, before space-reap frees the seat, so the
   * call would otherwise sit on a room it can no longer hear.
   *
   * The server's record ended it (fromServer): no end frames — the relay would
   * refuse them, `no_longer_a_party` — and no seat release from here; the seat
   * of someone no longer a member is space-reap's (REMOVED), with the SFU's
   * release. The SFU leave is this device's, as for every end.
   */
  async membershipEnded(conversationId: string): Promise<void> {
    const call = this.currentCall;
    if (!call || !call.isGroupCall || call.conversationId !== conversationId) return;
    await this.endCallInternal(CallEndReason.GROUP_MEMBERSHIP_ENDED, { fromServer: true });
  }

  /**
   * `userId`'s verified roster advanced: a device of theirs this phone is
   * in a call with may have been removed. Since Orama 0.4.6 a concealed capability is bound to no
   * device, so the gateway keeps a removed device's cap sockets and its seat open; the client
   * drops it the moment the removal is applied here:
   *   - a 1:1 call bound to that device ends, `PEER_DEVICE_REMOVED`, with nothing sent to it (no
   *     end frame is sealed to a device off the roster: `signals` replaces them);
   *   - a group call closes that party's pair and drops its seat here (`MeshCalls`).
   * MUTATION: the 1:1 path left to the next send — the media with a removed phone runs on until
   * this phone happens to signal.
   */
  async peerRosterAdvanced(userId: string): Promise<void> {
    const call = this.currentCall;
    const signaling = this.signaling;
    if (!call || !signaling || call.isGroupCall) return;
    const removal = await signaling.removedFromRoster(userId);
    if (this.currentCall !== call) return;
    if (removal.direct.includes(call.callId)) {
      logger.warn("call.peer_device_removed", { kind: "direct", callId: call.callId });
      await this.endCallInternal(CallEndReason.PEER_DEVICE_REMOVED, { signals: Promise.resolve() });
      return;
    }
    if (removal.mesh) {
      // The group call's own id (its session's), which is not the 1:1 call's it grew from.
      logger.warn("call.peer_device_removed", { kind: "mesh", callId: removal.mesh.callId });
      await this.mesh.partyDeviceRemoved(removal.mesh.callId, removal.mesh.userId);
    }
  }

  /**
   * The reason a block ends a call here: this account's own, or the other's.
   * A calls-only block is only ever this account's own: the person it blocks is
   * never told (call-block-user), so an end that names another's is a server
   * fact this device cannot place — said, never read as a person block.
   */
  private blockEndReason(block: CallEndedByBlock): CallEndReason {
    const mine = block.blockerUserId === this.config.userId;
    if (block.scope === "CALLS") {
      if (!mine) throw new Error("a calls-only block ended a call of the person it blocks");
      return CallEndReason.CALLS_BLOCKED_BY_YOU;
    }
    return mine ? CallEndReason.BLOCKED_BY_YOU : CallEndReason.BLOCKED_BY_THEM;
  }

  /**
   * A block between this account and the other person ends the 1:1 call with
   * them, ringing or live: `blockerUserId` blocked `blockedUserId`.
   * A Space is never ended by a block — it has other people in it — and a call
   * with anyone else is none of the block's.
   *
   * `scope` "CALLS": the blocker stopped only the other's CALLS —
   * "don't call me" — so it ends the call the blocker is rung for, on the
   * blocker's devices alone (the person blocked is never told); a call the
   * blocker placed is their own and stands, as call-start lets it through.
   *
   * `fromServer`: the block is the server's record already (user.blocked by
   * sync, on the blocker's other devices and the blocked person's), so this
   * device tells nobody. The blocking device itself (`false`) ends the call as
   * a hang-up does — the end frames, and for a call it placed the direct
   * `call.end` — since the block it just wrote reaches the server on the
   * outbox's cadence.
   */
  async endedByBlock(
    blockerUserId: string,
    blockedUserId: string,
    scope: CallBlockScope,
    opts: { fromServer: boolean },
  ): Promise<void> {
    const self = this.config.userId;
    if (self !== blockerUserId && (scope === "CALLS" || self !== blockedUserId)) return;
    const peer = self === blockerUserId ? blockedUserId : blockerUserId;
    // Every group call's judgement of the person, a ring's not answered yet included.
    this.mesh.noteBlocked(peer);
    const call = this.currentCall;
    if (!call || call.isGroupCall) return;
    // A group call goes on with the others: the person blocked is out of this phone's call.
    if (call.mesh) {
      await this.mesh.partyBlocked(call.callId, peer);
      return;
    }
    if ((call.callerId === self ? call.calleeId : call.callerId) !== peer) return;
    if (scope === "CALLS" && call.callerId !== blockedUserId) return;
    await this.endCallInternal(this.blockEndReason({ blockerUserId, scope }), opts);
  }

  /** Join a live Space: `hostId` is the Space's host as the local `spaces` row names it. */
  async joinGroupCallById(spaceId: string, conversationId: string, hostId: string): Promise<void> {
    return this.groupHandler.joinGroupCallById(spaceId, conversationId, hostId);
  }

  // ===========================================================================
  // End Call
  // ===========================================================================

  // ===========================================================================
  // Mesh calls of up to 4
  // ===========================================================================

  /** Why the call's Add cannot be tapped now (full, not live), or null. */
  addBlocked(): AddBlocked {
    return this.mesh.addBlocked(this.currentCall);
  }

  /** Whom this account may add to the live call: its contacts it can ring, not in the call. */
  async listAddable(): Promise<string[]> {
    const call = this.currentCall;
    if (!call) throw new Error("no call to add to");
    return this.mesh.addable(call);
  }

  /**
   * Ring `invitees` into the live call, after the veto round: escalates a 1:1
   * call, adds to a group call. One add at a time: asked again while one runs, the same
   * people are that add (its promise), anyone else is refused (`not_in_call`). While it runs,
   * the call screen draws its people from it (`pendingAdd`, `callTilesOf`): `call:add_progress`
   * says it at the start, at each profile read, and at its end — where its promise settles,
   * whatever the outcome, or where the call ends.
   * MUTATION: no single flight — a second Add escalates the same 1:1 call again, loses to the
   * first (`origin_call_escalated`) and says "couldn't add".
   */
  addToCall(invitees: readonly string[]): Promise<AddAnswer> {
    const running = this.addRunning;
    if (running) {
      const same =
        running.invitees.length === invitees.length &&
        invitees.every(u => running.invitees.includes(u));
      if (same) return running.promise;
      return Promise.reject(new CallCannotTakeError("not_in_call"));
    }
    const promise = this.runAdd(invitees);
    const entry = { invitees: [...invitees], profiles: new Map<string, LocalProfile>(), promise };
    this.addRunning = entry;
    this.emitAddProgress();
    // Each person's name and picture, read from this phone's own rows; not waited for.
    for (const userId of entry.invitees) {
      void this.resolveUserProfile(userId).then(profile => {
        if (this.addRunning !== entry) return;
        entry.profiles.set(userId, profile);
        this.emitAddProgress();
      });
    }
    const done = () => {
      if (this.addRunning !== entry) return;
      this.addRunning = null;
      this.emitAddProgress();
    };
    promise.then(done, done);
    return promise;
  }

  /** Whether an add of this phone's is on its way now (`addToCall`). */
  isAdding(): boolean {
    return this.addRunning !== null;
  }

  /** The people of the add on its way, as far as their profiles were read; null when none. */
  pendingAdd(): PendingInvitee[] | null {
    const running = this.addRunning;
    if (!running) return null;
    return running.invitees.map(userId => ({ userId, ...running.profiles.get(userId) }));
  }

  private emitAddProgress(): void {
    const pending = this.pendingAdd();
    this.emit("call:add_progress", { running: pending !== null, invitees: pending ?? [] });
  }

  private async runAdd(invitees: readonly string[]): Promise<AddAnswer> {
    const call = this.currentCall;
    const blocked = call ? this.mesh.addBlocked(call) : "not_in_call";
    if (!call || blocked !== null) throw new CallCannotTakeError(blocked ?? "not_in_call");
    let answer: AddAnswer;
    try {
      answer = await this.mesh.add(call, invitees);
    } catch (err) {
      // The call itself ended meanwhile (its group call included): the add is over with it, and
      // it is no failure of the add's to tell. MUTATION: rethrown as it came — a "couldn't add"
      // alert after the call the add was for has ended.
      const now = this.currentCall;
      const on = !!now && (now.callId === call.callId || now.mesh?.originCallId === call.callId);
      if (!on) {
        logger.info("call.mesh.add_stopped_by_call_end", {
          error: err instanceof Error ? err.name : "unknown",
        });
        throw new AddCallEndedError();
      }
      throw err;
    }
    const now = this.currentCall;
    if (now?.mesh) this.showMeshName(now);
    return answer;
  }

  /**
   * Whether this phone may remove `userId` from the group call now: it holds the call's host
   * seat, they are joined, and removing them would not end the call (`MeshCalls.removable`).
   */
  canRemoveFromCall(userId: string): boolean {
    const call = this.currentCall;
    return !!call?.mesh && this.mesh.removable(call).includes(userId);
  }

  /** The host removes `userId` from the group call. */
  async removeFromCall(userId: string): Promise<void> {
    const call = this.currentCall;
    if (!call?.mesh) throw new Error("no group call to remove from");
    await this.mesh.remove(call, userId);
    const now = this.currentCall;
    if (now?.mesh) this.showMeshName(now);
  }

  /** Answer a mesh ring: join, then offer to everyone in. A failure ends it here, said. */
  private async acceptMesh(call: Call): Promise<void> {
    try {
      await this.mesh.accept(call);
    } catch (error) {
      if (!this.isLive(call)) return;
      // Another call holds the microphone: the ring goes on and nothing was sent; the screen says why.
      if (isOtherCallInTheWay(error)) throw error;
      this.emit("call:error", { call, error: error as Error });
      await this.endCallInternal(CallEndReason.ERROR);
      throw error;
    }
  }

  /** "A, B and C": the people this phone is in the mesh call with. */
  private meshName(call: Call): string {
    return meshCallTitle(call, this.config.userId, "Someone");
  }

  /**
   * CallKit keeps the escalated call's CXCall (the 1:1's id): only its name
   * changes. No-op on Android, which has no call record to rename.
   */
  private showMeshName(call: Call): void {
    getCallKeepService().updateDisplay(call.mesh?.originCallId ?? call.callId, this.meshName(call));
  }

  /** Every per-call timer, cleared when a 1:1 call is handed to the mesh handler. */
  clearCallTimers(): void {
    this.clearRingTimeout();
    this.clearConnectTimeout();
    this.clearReconnectTimeout();
    this.clearIceRestartTimeout();
    this.pendingIceCandidates.clear();
  }

  async endCall(): Promise<void> {
    if (!this.currentCall) {
      return;
    }

    const reason =
      this.currentCall.state === CallState.CALLING
        ? CallEndReason.CANCELLED
        : CallEndReason.LOCAL_HANGUP;

    await this.endCallInternal(reason);
  }

  /**
   * `fromServer`: the end is already the server's record (call.ended by sync),
   * so this device tells nobody — no end frames and no direct call.end. (The
   * history row the caller still writes on call:ended dedupes on `:end`.)
   * `signals`: the caller of this sends what the other side hears, in place of
   * the end frames (rejectCall).
   */
  async endCallInternal(
    reason: CallEndReason,
    opts: { fromServer?: boolean; signals?: Promise<void> } = {},
  ): Promise<void> {
    // The end work (signals, seat, SFU leave) is started and NOT awaited — see
    // startEnd. Only an account teardown waits for it (endForTeardown).
    void this.startEnd(reason, opts);
  }

  /**
   * The body of endCallInternal. Ends the call here and now, and returns the
   * work that tells the outside it ended — the end signals, the Space seat
   * release and the SFU leave — which settles when each has, every failure
   * already logged. Resolves at once for a call that is not live.
   */
  private startEnd(
    reason: CallEndReason,
    opts: { fromServer?: boolean; signals?: Promise<void> },
  ): Promise<void> {
    console.log(`[CallManager] endCallInternal called with reason: ${reason}`);

    if (!this.currentCall) {
      return Promise.resolve();
    }

    if (this.currentCall.state === CallState.ENDED) {
      return Promise.resolve();
    }

    const call = this.currentCall;
    this.currentCall = null;
    // The add this phone was running is over with the call: no tile of it outlives the call.
    // MUTATION: left running — the grid's "Adding…" tile stays after the call ended.
    if (this.addRunning) {
      this.addRunning = null;
      this.emitAddProgress();
    }

    // Stop the Android camera/mic foreground service that kept capture alive in
    // the background (started in P2PCallHandler.initializeWebRTC). Runs on EVERY
    // real end path. No-op on iOS / if it was never started.
    const keep = getCallKeepService();
    keep.stopCallMediaService();
    // PiP teardown belongs HERE, not in updateCallState(ENDED): this method
    // detaches currentCall at the top, so the ENDED transition no-ops (the UI
    // gets ENDED via the call:ended emit). Disarm auto-enter AND expand out of an
    // active PiP window so a call the remote ended doesn't leave a stale floating
    // window. Idempotent / no-op when not in PiP / on iOS.
    keep.setPipEnabled(false, false);
    keep.exitPip();
    keep.disarmPipOverlay();
    keep.setShowWhenLocked(false);
    this.pip.reset();
    this.pipIdentities.clear();
    this.pipAvatar?.reset();
    this.videoPausedForBackground = false;
    this.cameraInFlight = null;

    // Ghost-ring guard for OUR OWN endings too (decline, hangup, error): the
    // caller's invite RETRANSMIT loop (3s ticks) can land after a local
    // decline — without this mark it passes the cancelled/staleness guards
    // (reject transit ≪ STALE_INVITE_MS) and re-seats a fresh RINGING call
    // for a call the user just declined. Clock-independent; the 60s TTL
    // covers the full retransmit window; the caller never receives its own
    // invite, so marking outgoing callIds is harmless.
    this.markCallIdCancelled(call.callId);

    this.clearRingTimeout();
    this.clearConnectTimeout();
    this.clearReconnectTimeout();
    this.clearIceRestartTimeout();
    this.pendingIceCandidates.clear();

    const isGroupCall = call.isGroupCall;

    // Update call state. A call that ends while reconnecting lasted until the
    // media was lost (reconnectingSince): what the screen showed, what history
    // keeps and what the server bills are that length, to the second.
    const talkedUntil = call.state === CallState.RECONNECTING ? call.reconnectingSince : undefined;
    call.state = CallState.ENDED;
    call.endReason = reason;
    call.endedAt = Date.now();
    if (call.connectedAt) {
      call.duration = Math.max(
        0,
        Math.floor(((talkedUntil ?? call.endedAt) - call.connectedAt) / 1000),
      );
    }

    // The end signals are STARTED here and never awaited before the call is
    // torn down. They ride the signaling socket, and the moment a call is most
    // often ended is the moment that socket is dead: the network dropped, the
    // call went to reconnecting, the user gave up and pressed hang up. Awaited,
    // that press waited out the RPC timeout before CallKit, the audio session
    // or the screen heard the call was over — the call stayed on screen, the
    // button did nothing, and only killing the app ended it. The other side
    // does not depend on these frames: it learns the end from the durable
    // call.end record, and from its media stopping.
    // `signals`: what this end tells the other side was decided by the caller
    // of this (a decline's reject, sent only if the server took the decline);
    // it replaces the end frames, and the sessions are kept until it is out.
    // A mesh call's end is this party's leave on the call's cap, then a
    // `group.leave` to each joined party, which reads the call at once (`MeshCalls.ended`). No `call.end`.
    const endSignals = call.mesh
      ? this.mesh.ended(call, opts).catch((err: unknown) => {
          // The leave is queued before the teardown and says its own failure
          // (`call.mesh.leave_not_queued`); this names whatever failed, with
          // the frame it failed in (a failure reported without a stack cannot be placed).
          logger.error("call.mesh.end_failed", {
            callId: call.callId,
            error: String(err),
            stack: err instanceof Error ? (err.stack ?? null) : null,
          });
        })
      : opts.signals
        ? opts.signals.catch((err: unknown) => {
            logFrameFailure("call.end.signal_failed", { callId: call.callId }, err);
          })
        : opts.fromServer
          ? Promise.resolve()
          : this.startEndSignals(call, reason, isGroupCall);
    // On iOS the app may be suspended the moment CallKit's call ends: the end frames go out
    // inside background time (endBackgroundTime.ts), at most the end-signal wait.
    holdBackgroundTimeUntil("call-end", this.afterEndSignals(endSignals), { callId: call.callId });

    if (isGroupCall) this.groupHandler.stopHeartbeat(call.callId);

    // Media goes FIRST, before anything below can throw or wait: the SFU leave
    // releases the microphone, and a failure further down must never leave it
    // held.
    // Cleanup SFU.
    let sfuLeft: Promise<void> = Promise.resolve();
    if (this.sfuClient) {
      const sfu = this.sfuClient;
      this.sfuClient = null;
      sfuLeft = sfu.leaveRoom().catch((err: unknown) => {
        logger.warn("call.end.sfu_leave_failed", { callId: call.callId, error: String(err) });
      });
    }

    // Cleanup WebRTC
    if (this.webrtcManager) {
      this.webrtcManager.cleanup();
      this.webrtcManager = null;
    }

    // A Space: this device's seat. Freed on the server unless the server is
    // what ended it here (the Space ended, this user was removed — the seats
    // are already free); the heartbeat stopped above either way.
    const seatReleased = opts.fromServer
      ? Promise.resolve()
      : isGroupCall
        ? this.groupHandler.releaseSeat(call)
        : Promise.resolve();

    // A pre-connect ending (hang-up mid-ring, ring timeout, a remote decline) is
    // the ring's end, sent to every device that rang as a stored deposit with
    // `r` phase end: it is the call's own end frame
    // (`startEndSignals` → `CallSignaling.sendEnd`), and stops a phone whose app
    // is not running at its push. Nothing on the server is told: it holds no call.

    // Emit events
    this.emit("call:ending", { call, reason });

    if (this.signaling) {
      const signaling = this.signaling;
      // The sessions the end frames are sealed on go when those frames are out,
      // or when the wait is over — whichever is first. Unless the call is live
      // again by then: a group call rejoined under the same id has set its
      // state afresh, and clearing it would leave the rejoined call with no
      // context to seal or open a single frame under.
      void this.afterEndSignals(endSignals).then(() => {
        if (this.currentCall?.callId === call.callId) return;
        signaling.clearPeer(call.callId);
      });
    }

    this.emit("call:ended", { call, reason });
    // The call told to the system ends with it, on every end path, whatever the audio driver
    // did with its own end (it decides the tone; this one is a no-op then). By key: an older
    // call's end never ends a newer call's.
    getSystemCall().end(nativeCallIdOf(call));
    console.log("[CallManager] Call ended:", callTag(call.callId), "reason:", reason);
    // The end work is tracked until it settles, so an account teardown right
    // after a hang-up still waits for it. The call-history write
    // GlobalCallOverlay makes on call:ended joins it through trackEndWork: it
    // queues the outbox `call.end` row, which must be in the outbox before the
    // infra shuts down under it.
    const work = Promise.all([endSignals, seatReleased, sfuLeft]).then(() => undefined);
    this.trackEndWork(work);
    return work;
  }

  /**
   * Register work that belongs to a call's end — the history write a
   * `call:ended` listener makes — so an account teardown waits for it, within
   * the same bound as the rest of the end work. A failure is logged,
   * never thrown into the teardown.
   */
  trackEndWork(work: Promise<unknown>): void {
    const tracked = work.then(
      () => undefined,
      (err: unknown) => {
        teardownLog.warn("call.end.work_failed", { error: String(err) });
      },
    );
    this.endWork.add(tracked);
    void tracked.finally(() => this.endWork.delete(tracked));
  }

  /**
   * End the live call because its ACCOUNT is going away from this device
   * (logout, forget, vanish, an account switch), and wait for ALL the end work
   * still out — this call's and a call that was hung up just before — but no
   * longer than END_SIGNALS_WAIT_MS per wait: a dead network must not hold a
   * sign-out. Without it the call outlived the infra it ran on: the SFU
   * reconnect loop threw "infra not initialized", `call:ended` never fired and
   * CallKit kept the microphone.
   * A call still ringing here is left ringing on the account's other devices:
   * this device says nothing (`signals`). A call seated while the wait ran
   * (any call, IDLE included) is ended the same way, up to TEARDOWN_PASSES
   * times, so the reset after this never has to end one with ERROR.
   * End work that timed out once is not waited for again. `timedOut`: a wait
   * ran out.
   */
  async endForTeardown(): Promise<{ timedOut: boolean }> {
    let timedOut = false;
    for (let pass = 0; pass < CallManager.TEARDOWN_PASSES; pass++) {
      this.endSeatedCallForTeardown();
      const waiting = [...this.endWork].filter(w => !this.abandonedEndWork.has(w));
      // Nothing out: either nothing was seated or the work all settled. Work a
      // call seated AND ended inside a wait left behind is waited for here, on
      // the next pass, so this is the only exit.
      if (waiting.length === 0) break;
      let settled = false;
      const all = Promise.all(waiting).then(() => {
        settled = true;
      });
      await this.afterEndSignals(all);
      if (!settled) {
        timedOut = true;
        for (const w of waiting) if (this.endWork.has(w)) this.abandonedEndWork.add(w);
      }
    }
    return { timedOut };
  }

  /**
   * One pass of endForTeardown: end the call seated now, if any (any state,
   * IDLE included), the way a teardown ends a call — CANCELLED while calling,
   * and a ringing invite says nothing, so the account's other devices keep
   * ringing.
   */
  private endSeatedCallForTeardown(): void {
    const call = this.currentCall;
    if (!call || call.state === CallState.ENDED) return;
    const reason =
      call.state === CallState.CALLING ? CallEndReason.CANCELLED : CallEndReason.LOCAL_HANGUP;
    void this.startEnd(reason, isIncomingRinging(call) ? { signals: Promise.resolve() } : {});
  }

  /**
   * Start every signal that tells the other side this device ended the call.
   * Each one reads which call it belongs to as it starts, so a call seated
   * after this one can never have its frames sent in this one's name.
   */
  private startEndSignals(call: Call, reason: CallEndReason, isGroupCall: boolean): Promise<void> {
    const signaling = this.signaling;
    if (!signaling) return Promise.resolve();
    const sends: { signal: string; send: Promise<void> }[] = [];

    // ANSWERED_ELSEWHERE did not end the call — another device of this account
    // has it — so this device says nothing to the other side about ending it.
    // A Space is never ended peer to peer: leaving it is this device's seat
    // (space.leave, below), and ending it for everyone is the server's
    // (space.end → space.ended). Its peers hear only participant_leave.
    // DECLINED_ELSEWHERE the same: the declining device told the caller.
    const shouldSendCallEnd =
      !isGroupCall &&
      reason !== CallEndReason.REMOTE_HANGUP &&
      reason !== CallEndReason.ANSWERED_ELSEWHERE &&
      reason !== CallEndReason.DECLINED_ELSEWHERE;

    if (shouldSendCallEnd) {
      const endPayload: CallEndPayload = {
        callId: call.callId,
        conversationId: call.conversationId,
        enderId: this.config.userId,
        reason,
        // The length this call recorded (above), never a second reading of
        // the clock: one call, one length.
        duration: call.connectedAt ? call.duration : 0,
        timestamp: Date.now(),
      };
      // The call's end frame can only be sent once a peer/group encryption
      // context exists. A call that ended before its ring went out has none,
      // and nothing rang to be told.
      if (signaling.hasCallContext(call.callId)) {
        sends.push({ signal: "call.end", send: signaling.sendEnd(endPayload) });
      }
    }

    if (this.sfuClient && reason !== CallEndReason.REMOTE_HANGUP) {
      sends.push({
        signal: "call.participant_leave",
        send: signaling.sendParticipantLeave({
          callId: call.callId,
          conversationId: call.conversationId,
          userId: this.config.userId,
          action: "leave",
          timestamp: Date.now(),
        }),
      });
    }

    return Promise.all(
      sends.map(({ signal, send }) =>
        send.catch((err: unknown) => {
          logFrameFailure("call.end.signal_failed", { callId: call.callId, signal }, err);
        }),
      ),
    ).then(() => undefined);
  }

  /** Settles when the end signals are out, or after END_SIGNALS_WAIT_MS. */
  private afterEndSignals(endSignals: Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<void>(resolve => {
      timer = setTimeout(resolve, CallManager.END_SIGNALS_WAIT_MS);
    });
    return Promise.race([endSignals, waited]).finally(() => clearTimeout(timer));
  }

  // ===========================================================================
  // Media Controls
  // ===========================================================================

  /**
   * Carry a mute or an unmute out on the microphone: a mute frees the capture, an
   * unmute captures again. The person's state is already
   * flipped and broadcast; the capture follows. An unmute the OS refuses puts the
   * call back to muted and says so (`call:error`: the permission's carries
   * `media_permission_denied`, which the overlay answers with the "Microphone
   * access needed" sheet) — never an unmuted call with a dead microphone.
   */
  private settleMicrophone(call: Call, muted: boolean): void {
    // An unmute also clears a mute a car or a watch set on the system's call. The app never sets
    // the system's mute: nothing of ours can leave the phone's microphone muted after a call.
    if (!muted) getSystemCall().unmute(nativeCallIdOf(call));
    const settled = this.sfuClient
      ? this.sfuClient.setMuted(muted)
      : this.webrtcManager?.setAudioMuted(muted);
    if (!settled) return;
    settled.catch(error => {
      if (error instanceof CallMediaAfterEndError || !this.isLive(call)) return;
      logger.error("call.mic_settle_failed", {
        callId: call.callId,
        muted,
        cause: String(error),
      });
      // Whatever failed, the microphone is not live: the call is muted, and the system's call
      // screen is told so.
      call.isLocalAudioMuted = true;
      this.emit("call:local_mute", { call, muted: true });
      sendBestEffort(
        "media_state",
        this.signaling?.sendMediaState({
          callId: call.callId,
          conversationId: call.conversationId,
          userId: this.config.userId,
          isAudioMuted: true,
          timestamp: Date.now(),
        }),
      );
      this.emit("call:state_changed", { call, previousState: call.state });
      this.emit("call:error", { call, error: error as Error });
    });
  }

  /**
   * The one place a call's mute changes: the state, the microphone, the other side. A change
   * this app makes (`person`: the mute button, a moderator's mute, leaving the stage) is also
   * told to the system's call screen, so CallKit and the lock screen show what the app does; a
   * change the system made (`system`) is not told back.
   */
  private applyLocalMute(call: Call, muted: boolean, from: "person" | "system"): void {
    call.isLocalAudioMuted = muted;
    this.settleMicrophone(call, muted);
    sendBestEffort(
      "media_state",
      this.signaling?.sendMediaState({
        callId: call.callId,
        conversationId: call.conversationId,
        userId: this.config.userId,
        isAudioMuted: muted,
        timestamp: Date.now(),
      }),
    );
    if (from === "person") this.emit("call:local_mute", { call, muted });
  }

  toggleMute(): boolean {
    const call = this.currentCall;
    if (!call) return false;
    if (!this.sfuClient && !this.webrtcManager) return false;
    this.applyLocalMute(call, !call.isLocalAudioMuted, "person");
    return call.isLocalAudioMuted;
  }

  toggleVideo(): boolean {
    if (!this.currentCall) return false;

    // Debounce
    const now = Date.now();
    if (now - this.lastVideoToggleTime < CallManager.VIDEO_TOGGLE_DEBOUNCE_MS) {
      return this.currentCall.isLocalVideoEnabled;
    }
    this.lastVideoToggleTime = now;
    this.videoIntentEpoch++;

    if (this.sfuClient) {
      const call = this.currentCall;
      // A Space joins with the microphone only, so there is no camera to flip
      // here: on opens one (permission, capture, publish; non-optimistic, like
      // the 1:1 upgrade: the flag flips on success, a refusal leaves the Space
      // up with audio), off lets it go.
      if (!call.isLocalVideoEnabled) {
        void this.openSpaceCamera(call, this.sfuClient);
        return call.isLocalVideoEnabled;
      }
      call.isLocalVideoEnabled = false;
      void this.closeSpaceCamera(call, this.sfuClient);
      return false;
    }

    if (!this.webrtcManager) {
      return false;
    }

    const newState = !this.currentCall.isLocalVideoEnabled;

    // Enabling with NO live video track = audio→video UPGRADE: a new camera
    // track must be added and the SDP renegotiated (a plain track.enabled
    // flip has nothing to flip — the old code silently no-opped here, which
    // is why enabling the camera mid-voice-call did nothing). enableVideo
    // runs async (camera gate + getUserMedia + renegotiation). NON-OPTIMISTIC
    // return: the store flips only via enableVideo's call:state_changed on
    // SUCCESS — an optimistic true mounted the local RTCView on a track-less
    // stream (permanent black preview) and stuck the button ON after a
    // denial. In-flight guard: the permission dialog outlives the toggle
    // debounce, so a second tap must not start a second capture (two video
    // m-lines).
    if (newState && !this.webrtcManager.hasLiveVideoTrack()) {
      // An acquire already running for this call (the deferred resume's)
      // honours the user's LATEST intent when it lands: record it now.
      if (this.cameraInFlight === this.currentCall) this.currentCall.isLocalVideoEnabled = true;
      void this.enableVideo();
      return this.currentCall.isLocalVideoEnabled;
    }

    this.currentCall.isLocalVideoEnabled = newState;
    // The user's explicit "camera off" while the camera is still deferred is
    // an answer: the resume must never turn it on against them.
    if (!newState) this.webrtcManager.clearVideoDeferral();
    this.webrtcManager.toggleVideo(newState);

    sendBestEffort(
      "media_state",
      this.signaling?.sendMediaState({
        callId: this.currentCall.callId,
        conversationId: this.currentCall.conversationId,
        userId: this.config.userId,
        isVideoEnabled: newState,
        timestamp: Date.now(),
      }),
    );

    return this.currentCall.isLocalVideoEnabled;
  }

  /**
   * Turn the camera on in a Space: the permission (asked now, never at the
   * join), the capture, the publish to the SFU. A refusal or failure leaves the
   * person in the Space with their audio and says so (`call:error`: the
   * permission's carries `media_permission_denied`, which the overlay answers
   * with the "Camera access needed" sheet). One at a time per call: the
   * permission dialog outlives the toggle debounce.
   */
  private async openSpaceCamera(call: Call, sfu: SFUClient): Promise<void> {
    if (this.cameraInFlight === call) return;
    this.cameraInFlight = call;
    try {
      await ensureCameraPermission();
      if (!this.isLive(call) || this.sfuClient !== sfu) return;
      const localStream = await sfu.addVideoTrack();
      // Ended while the camera was being opened: the room's leave released the
      // stream this track is on.
      if (!this.isLive(call)) return;
      call.isLocalVideoEnabled = true;
      // The native RTCView resolves a stream's video track once, at set time:
      // re-emit so the self-view binds the track that was just added.
      this.emit("call:local_stream", localStream);
      sendBestEffort(
        "media_state",
        this.signaling?.sendMediaState({
          callId: call.callId,
          conversationId: call.conversationId,
          userId: this.config.userId,
          isVideoEnabled: true,
          timestamp: Date.now(),
        }),
      );
      this.emit("call:state_changed", { call, previousState: call.state });
    } catch (error) {
      if (error instanceof CallMediaAfterEndError || !this.isLive(call)) return;
      logger.error("call.space_camera_open_failed", { callId: call.callId, cause: String(error) });
      call.isLocalVideoEnabled = false;
      // The button must visibly return to OFF.
      this.emit("call:state_changed", { call, previousState: call.state });
      this.emit("call:error", { call, error: error as Error });
    } finally {
      if (this.cameraInFlight === call) this.cameraInFlight = null;
    }
  }

  /** Turn the Space camera off: tell the room, then let the capture go. */
  private async closeSpaceCamera(call: Call, sfu: SFUClient): Promise<void> {
    sendBestEffort(
      "media_state",
      this.signaling?.sendMediaState({
        callId: call.callId,
        conversationId: call.conversationId,
        userId: this.config.userId,
        isVideoEnabled: false,
        timestamp: Date.now(),
      }),
    );
    try {
      await sfu.releaseVideoTrack();
    } catch (error) {
      if (!this.isLive(call)) return;
      // A camera that stays captured is the indicator still lit: said, loudly.
      logger.error("call.space_camera_close_failed", { callId: call.callId, cause: String(error) });
      this.emit("call:error", { call, error: error as Error });
    }
    if (this.isLive(call)) {
      this.emit("call:local_stream", sfu.getLocalStream());
      this.emit("call:state_changed", { call, previousState: call.state });
    }
  }

  /**
   * iOS background → pause local video. iOS cannot capture the camera in the
   * background (even while showing the remote peer in PiP), so the outbound
   * video would freeze on the peer's screen. We disable the local video track
   * and signal media_state(off) → the peer renders "camera off" (avatar) instead
   * of a frozen last frame. Android keeps capture alive via the camera foreground
   * service, so this is iOS-only. Foreground restores it (resumeVideoAfterBackground).
   */
  private pauseVideoForBackground(): void {
    if (Platform.OS !== "ios") return;
    const call = this.currentCall;
    if (!call || this.videoPausedForBackground) return;
    // ONLY touch the video of an already-CONNECTED call. Never during the
    // open/accept phase (RINGING/CALLING/CONNECTING) — on a locked iPhone the
    // CallKit-answer transition flaps AppState background↔active, and pausing
    // the track / emitting call:state_changed mid-setup broke the incoming
    // video call from coming up. A call that isn't connected has no live
    // outbound video to "freeze" on the peer anyway.
    if (call.state !== CallState.CONNECTED) return;
    // A deferred camera was never started: there is nothing to pause, and
    // pausing it would overwrite the user's intent with an audio-only call.
    if (this.webrtcManager?.isVideoDeferred()) return;
    const isVideoCall = call.callType === CallType.VIDEO || call.callType === CallType.GROUP_VIDEO;
    if (!isVideoCall || !call.isLocalVideoEnabled) return;
    this.videoPausedForBackground = true;
    this.applyLocalVideoActive(false);
  }

  /** iOS foreground → restore video we auto-paused on background (only that). */
  private resumeVideoAfterBackground(): void {
    if (Platform.OS !== "ios") return;
    if (!this.videoPausedForBackground) return;
    this.videoPausedForBackground = false;
    // The camera is still deferred: `resumeDeferredVideo` acquires it on this
    // same edge, and only one path acts.
    if (this.webrtcManager?.isVideoDeferred()) return;
    this.applyLocalVideoActive(true);
  }

  /**
   * Raw local-video enable/disable for the background pause/resume path: flip the
   * existing track (NOT the audio→video upgrade in toggleVideo), broadcast
   * media_state so the peer's UI flips, and emit call:state_changed so the local
   * store mirrors it via the existing GlobalCallOverlay listener.
   */
  private applyLocalVideoActive(enabled: boolean): void {
    const call = this.currentCall;
    if (!call) return;
    call.isLocalVideoEnabled = enabled;
    if (this.sfuClient) {
      if (enabled) this.sfuClient.startVideo();
      else this.sfuClient.stopVideo();
    } else {
      this.webrtcManager?.toggleVideo(enabled);
    }
    sendBestEffort(
      "media_state",
      this.signaling?.sendMediaState({
        callId: call.callId,
        conversationId: call.conversationId,
        userId: this.config.userId,
        isVideoEnabled: enabled,
        timestamp: Date.now(),
      }),
    );
    this.emit("call:state_changed", { call, previousState: call.state });
  }

  /**
   * Audio→video upgrade (1:1): add a camera track mid-call and renegotiate
   * (perfect negotiation — `onnegotiationneeded` fires off the addTrack and
   * the P2P handler sends the offer). Standards path: SDP gains the video
   * m-line via renegotiation; downgrade later is just `track.enabled=false`
   * (no m-line removal). Camera permission is gated HERE, before any track
   * capture; denial surfaces via call:error → "Open Settings".
   */
  async enableVideo(): Promise<void> {
    const call = this.currentCall;
    if (!call || !this.webrtcManager) return;
    try {
      const localStream = await this.addCameraTrack(call, this.webrtcManager);
      // An acquire is already running for this call and reports the result.
      if (!localStream) return;
      // Ended while the camera was being acquired: see resumeDeferredVideo.
      if (!this.isLive(call)) return;
      call.isLocalVideoEnabled = true;
      // Re-emit the local stream so the UI re-binds: the native RTCView
      // resolves a stream's video track ONCE at streamURL-set time — a track
      // added later never renders without a re-mount (CallScreen keys the
      // view on the video track id off this emit).
      this.emit("call:local_stream", localStream);
      // NO media_state here: the remote's UI flips truthfully on the
      // renegotiated track's arrival (track:added → remoteVideoEnabled). A
      // premature signal mounted the remote RTCView on the audio-only stream
      // (black video). media_state remains the channel for ENABLE/DISABLE
      // toggles of an existing track.
      this.emit("call:state_changed", { call, previousState: call.state });
    } catch (error) {
      if (!this.isLive(call)) return;
      console.error("[CallManager] enableVideo failed:", error);
      call.isLocalVideoEnabled = false;
      // Force the store back in sync (the button must visibly return to OFF).
      this.emit("call:state_changed", { call, previousState: call.state });
      this.emit("call:error", { call, error: error as Error });
    }
  }

  /**
   * Flip the local camera in place (1:1 and Space alike: the stream is whichever
   * the call owns). Returns the facing the track now reports; the UI mirrors
   * from the store, which `setLocalStream` and the caller keep from the track.
   */
  async switchCamera(): Promise<CameraFacing> {
    return switchLocalCamera(this.getLocalStream());
  }

  toggleSpeaker(): boolean {
    if (!this.currentCall) return false;

    const next = !this.currentCall.isSpeakerEnabled;
    this.currentCall.isSpeakerEnabled = next;
    // Route through the single audio owner so the native output route actually
    // changes (this used to only flip the flag and route nothing).
    this.audioController?.setSpeaker(next);
    return next;
  }

  setMuted(muted: boolean): void {
    if (!this.currentCall || !this.webrtcManager) return;
    this.applyLocalMute(this.currentCall, muted, "person");
  }

  getLocalStream(): MediaStream | null {
    if (this.sfuClient) {
      return this.sfuClient.getLocalStream() as MediaStream | null;
    }
    return (this.webrtcManager?.getLocalStream() || null) as MediaStream | null;
  }

  getRemoteStream(userId: string): MediaStream | undefined {
    return this.webrtcManager?.getRemoteStream(userId) as MediaStream | undefined;
  }

  // ===========================================================================
  // Permissions (Group Calls)
  // ===========================================================================

  /**
   * The host asks a stage member to turn their camera on: they see "<host>
   * wants to enable your camera" and choose. Only a request — turning the
   * camera ON is the person's, and the camera is turned OFF by a moderator
   * through the server (`muteCameraInSpace`), which holds at the SFU.
   */
  async askToTurnCameraOn(targetUserId: string): Promise<void> {
    if (!this.currentCall || !this.signaling) return;

    if (this.currentCall.callerId !== this.config.userId) {
      logger.warn("space.camera_ask_not_host", { callId: this.currentCall.callId });
      return;
    }
    if (!this.currentCall.isGroupCall) {
      throw new Error("askToTurnCameraOn: only a Space asks for a camera");
    }

    await this.signaling.sendVideoConsentRequest({
      callId: this.currentCall.callId,
      conversationId: this.currentCall.conversationId,
      hostId: this.config.userId,
      targetUserId,
      timestamp: Date.now(),
    });
    this.emit("call:video_consent_requested", { targetUserId });
  }

  /**
   * Answer the host's request for the camera. The result names what happened,
   * because five different things used to look like one `false`:
   *   - `opened`   — accepted, and the camera is on;
   *   - `failed`   — accepted, and the camera did not open (permission or capture
   *                  refused: `call:error` said why);
   *   - `declined` — the person said no;
   *   - `held`     — they said yes, but a moderator's decision holds the camera
   *                  off (the request may have been sent before the decision,
   *                  and an app that opened the camera anyway would publish into
   *                  a room that forwards nothing of it). The host is told `held`,
   *                  not "declined": the person did not refuse;
   *   - `gone`     — there is no call to answer, or it ended (or another began)
   *                  while the decision was read. Nothing is sent or opened.
   */
  async respondToVideoConsent(accepted: boolean): Promise<VideoConsentResult> {
    if (!this.currentCall || !this.signaling) return "gone";

    const call = this.currentCall;
    const held =
      accepted &&
      call.isGroupCall &&
      (await this.getSpaceDeps().spaceRepo.isVideoMuted(call.callId, this.config.userId));
    // The call may have ended, or another begun, while the decision was read.
    if (this.currentCall !== call || !this.signaling) return "gone";
    const answer: VideoConsentAnswer = !accepted ? "declined" : held ? "held" : "accepted";

    await this.signaling.sendVideoConsentResponse({
      callId: call.callId,
      conversationId: call.conversationId,
      userId: this.config.userId,
      answer,
      timestamp: Date.now(),
    });
    // …and again while the answer was on the wire: the camera is opened on the
    // call this answer was for, or not at all.
    if (this.currentCall !== call) return "gone";

    if (answer === "accepted" && !call.isLocalVideoEnabled) {
      const sfu = this.sfuClient;
      if (!sfu) throw new Error("a request for the camera reached a call with no SFU client");
      // Awaited: the result says whether the camera is on, not that it was asked
      // for (the permission and the capture can refuse).
      await this.openSpaceCamera(call, sfu);
    }

    const result: VideoConsentResult =
      answer === "accepted"
        ? call.isLocalVideoEnabled
          ? "opened"
          : "failed"
        : answer === "held"
          ? "held"
          : "declined";
    this.emit("call:video_consent_responded", { result });
    return result;
  }

  // ===========================================================================
  // Helpers (public for handlers)
  // ===========================================================================

  /**
   * Construct a Call domain object with pre-populated participants Map.
   *
   * Per the unified-participant model (no separate callerName/calleeName
   * fields on Call), display data lives ONLY on participants. Handlers must
   * resolve caller + (for 1:1) callee profiles via `resolveUserProfile`
   * and pass them via `participants` so reads through `getCaller(call)` /
   * `getCallee(call)` work immediately. The Map may be empty for group
   * calls where participants arrive dynamically via SFU welcome.
   */
  createCallObject(params: {
    callId: string;
    conversationId: string;
    callType: CallType;
    direction: CallDirection;
    callerId: string;
    calleeId?: string;
    isGroupCall: boolean;
    participants?: Map<string, CallParticipant>;
  }): Call {
    return {
      callId: params.callId,
      conversationId: params.conversationId,
      callType: params.callType,
      direction: params.direction,
      state: CallState.IDLE,
      callerId: params.callerId,
      calleeId: params.calleeId,
      isGroupCall: params.isGroupCall,
      participants: params.participants ?? new Map(),
      startedAt: Date.now(),
      duration: 0,
      isLocalAudioMuted: false,
      isLocalVideoEnabled: params.callType === CallType.VIDEO,
      isSpeakerEnabled:
        params.callType === CallType.VIDEO || params.callType === CallType.GROUP_VIDEO,
      networkQuality: 5,
    };
  }

  updateCallState(newState: CallState): void {
    if (!this.currentCall) return;

    const previousState = this.currentCall.state;
    this.currentCall.state = newState;
    // The moment the media was lost, kept until it is back (endCallInternal
    // ends a call that never reconnected at it).
    if (newState === CallState.RECONNECTING && previousState !== CallState.RECONNECTING) {
      this.currentCall.reconnectingSince = Date.now();
    } else if (newState === CallState.CONNECTED) {
      this.currentCall.reconnectingSince = undefined;
    }

    // Picture-in-Picture lifecycle: arm system auto-enter once the call is
    // connected (so leaving the app floats the call window) and disarm when it
    // ends. Edge-triggered on the transition to avoid redundant native calls.
    // No-op on iOS (RTCView iosPIP prop), and on Android when unsupported.
    // Post-answer ICE deadline: arm a CONNECT_TIMEOUT_MS (20s) timer on entering
    // CONNECTING so a call that never establishes (orama ZERO-ICE) ends + releases
    // the camera/mic instead of hanging. Cleared on CONNECTED/ENDED below.
    // A 1:1 call enters CONNECTING once answered (P2PCallHandler accept,
    // SignalingHandler on the callee's accept), so this is its post-answer
    // deadline. A Space is CONNECTING from the tap, while `space.start` /
    // `space.join` may still wait on the network: its deadline is armed by
    // GroupCallHandler where the SFU join begins.
    if (
      newState === CallState.CONNECTING &&
      previousState !== CallState.CONNECTING &&
      !this.currentCall.isGroupCall &&
      // A mesh call's deadlines are its pairs' (meshPairs): one pair that never
      // connects is lost, the call is not.
      !this.currentCall.mesh
    ) {
      this.startConnectTimeout();
    }

    // Picture-in-Picture lifecycle: arm system auto-enter once the call is
    // connected (so leaving the app floats the call window) and disarm when it
    // ends. Edge-triggered on the transition to avoid redundant native calls.
    // No-op on iOS (RTCView iosPIP prop), and on Android when unsupported.
    if (newState === CallState.CONNECTED && previousState !== CallState.CONNECTED) {
      // Connected → cancel the ring + connect deadlines and arm PiP auto-enter
      // with the right shape (video → portrait person, audio → square avatar).
      this.clearRingTimeout();
      this.clearConnectTimeout();
      void this.resumeDeferredVideo();
      const isVideo =
        this.currentCall.callType === CallType.VIDEO ||
        this.currentCall.callType === CallType.GROUP_VIDEO;
      const keep = getCallKeepService();
      keep.setPipEnabled(true, isVideo);
      // Arm the native PiP overlay (avatar + native timer) with the REMOTE party's
      // name + the connect time, so the floating window shows who you're talking
      // to and a live duration even while the Activity is paused in PiP.
      const remoteName = this.currentCall.mesh
        ? this.meshName(this.currentCall)
        : ((this.currentCall.direction === CallDirection.INCOMING
            ? getCallerName(this.currentCall)
            : getCalleeName(this.currentCall)) ?? "");
      keep.armPipOverlay({
        name: remoteName,
        startedAtMs: this.currentCall.connectedAt ?? Date.now(),
        // Live remote video in the PiP window when available (resolved natively
        // by this react tag); falls back to the avatar when absent / audio call.
        streamUrl: isVideo ? this.pip.current() : undefined,
      });
    }
    // NB: PiP disarm + exitPip live in endCallInternal (the canonical end
    // chokepoint), NOT here — this method's ENDED transition no-ops in the normal
    // end path (currentCall is detached first; ENDED reaches the UI via
    // call:ended), so wiring teardown to it would never fire.

    this.emit("call:state_changed", { call: this.currentCall, previousState });
    console.log(`[CallManager] State: ${previousState} -> ${newState}`);
  }

  // ===========================================================================
  // Timeout Management (public for handlers)
  // ===========================================================================

  startRingTimeout(): void {
    this.clearRingTimeout();
    this.ringTimeout = setTimeout(() => {
      // The ring window (answer wait) elapsed with no answer. The post-answer
      // CONNECTING/ICE deadline is handled separately by the connect-timeout
      // (CONNECT_TIMEOUT_MS) armed on the CONNECTING transition.
      const c = this.currentCall;
      if (c?.state === CallState.RINGING || c?.state === CallState.CALLING) {
        // A mesh ring (an added person's, RINGING here) says MISSED to the
        // server itself, at once: the others see "Didn't answer" now, and the
        // server's ring window is only the backstop for a phone that is off.
        if (c.mesh && c.state === CallState.RINGING) {
          void this.mesh.missRing(c).catch((err: unknown) => {
            logger.error("call.mesh.miss_not_queued", { callId: c.callId, error: String(err) });
          });
          return;
        }
        // A 1:1 signal: a group call has no peer to tell, and every member
        // would drop it (group calls hear an allow-list).
        if (!c.isGroupCall && !c.mesh) {
          sendBestEffort("timeout", this.signaling?.sendTimeout(c.callId, c.conversationId));
        }
        this.endCallInternal(CallEndReason.NO_ANSWER);
      }
    }, RING_TIMEOUT_MS);
  }

  clearRingTimeout(): void {
    if (this.ringTimeout) {
      clearTimeout(this.ringTimeout);
      this.ringTimeout = null;
    }
  }

  /**
   * Post-answer ICE deadline (CONNECT_TIMEOUT_MS, 20s). Armed when the call
   * enters CONNECTING. If it's STILL CONNECTING when this fires, the peer
   * connection never established — most often orama TURN returning ZERO relay
   * candidates under force-relay, where onIceConnectionStateChange may never emit
   * "failed", leaving the call hung with the camera/mic FGS held and no visible
   * call. End it so the media releases. The ICE-failed path still ends faster
   * when it fires; this is the backstop for orama TURN flakiness. CONNECTED/ENDED
   * clear the timer (in updateCallState), so an established call is never reaped.
   */
  startConnectTimeout(): void {
    this.clearConnectTimeout();
    this.connectTimeout = setTimeout(() => {
      const c = this.currentCall;
      if (c?.state === CallState.CONNECTING) {
        // A 1:1 signal: a group call has no peer to tell, and every member
        // would drop it (group calls hear an allow-list).
        if (!c.isGroupCall) {
          sendBestEffort("timeout", this.signaling?.sendTimeout(c.callId, c.conversationId));
        }
        // The call is given up without ever connecting: that is the failure
        // the user is told about ("Couldn't connect"), reported here, where
        // it is final — not at each ICE failure a restart may still recover.
        // Before the teardown, so the overlay still sees the call.
        this.emit("call:error", { call: c, error: new Error("The call did not connect") });
        // Answered, never connected: a failed connection, not a missed call
        // (NO_ANSWER drew it as missed in the history).
        this.endCallInternal(CallEndReason.CONNECTION_FAILED);
      }
    }, CONNECT_TIMEOUT_MS);
    this.connectDeadlineExtended = false;
  }

  /**
   * An ICE failure while the call is still setting up starts a restart (the
   * callee's) that needs a connect window of its own: the deadline is armed
   * again, ONCE per call, so a restart begun two seconds before it is not cut
   * off as it starts, and a call that keeps failing still
   * ends.
   */
  extendConnectTimeoutForRestart(): void {
    if (this.connectTimeout === null || this.connectDeadlineExtended) return;
    this.startConnectTimeout();
    this.connectDeadlineExtended = true;
    logger.info("call.connect_deadline_extended", { callId: this.currentCall?.callId ?? null });
  }

  clearConnectTimeout(): void {
    if (this.connectTimeout) {
      clearTimeout(this.connectTimeout);
      this.connectTimeout = null;
    }
  }

  startReconnectTimeout(): void {
    this.clearReconnectTimeout();
    this.reconnectTimeout = setTimeout(() => {
      if (this.currentCall?.state === CallState.RECONNECTING) {
        this.endCallInternal(CallEndReason.CONNECTION_FAILED);
      }
    }, RECONNECT_TIMEOUT_MS);
  }

  clearReconnectTimeout(): void {
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }
  }

  clearIceRestartTimeout(): void {
    if (this.iceRestartTimeout) {
      clearTimeout(this.iceRestartTimeout);
      this.iceRestartTimeout = null;
    }
  }

  /** `null` once the timer has fired: it is no longer scheduled. */
  setIceRestartTimeout(timeout: ReturnType<typeof setTimeout> | null): void {
    this.iceRestartTimeout = timeout;
  }

  /** A restart is scheduled and has not started yet. */
  hasIceRestartTimeout(): boolean {
    return this.iceRestartTimeout !== null;
  }

  // ===========================================================================
  // ICE Candidate Queue (public for handlers)
  // ===========================================================================

  queueIceCandidate(peerId: string, payload: ICECandidatePayload): void {
    const queue = this.pendingIceCandidates.get(peerId) || [];
    queue.push(payload);
    this.pendingIceCandidates.set(peerId, queue);
  }

  async processQueuedIceCandidates(peerId: string): Promise<void> {
    const queue = this.pendingIceCandidates.get(peerId);
    if (!queue || queue.length === 0) return;

    console.log(`[CallManager] Processing ${queue.length} queued ICE candidates for ${peerId}`);
    this.pendingIceCandidates.delete(peerId);

    for (const payload of queue) {
      try {
        const candidate = JSON.parse(payload.candidate);
        await this.webrtcManager?.addIceCandidate(peerId, candidate);
      } catch (error) {
        console.error("[CallManager] Failed to add queued ICE candidate:", error);
      }
    }
  }

  // ===========================================================================
  // Cleanup
  // ===========================================================================

  cleanup(): void {
    this.lifecycle += 1;
    if (this.currentCall) {
      this.endCallInternal(CallEndReason.ERROR);
    }

    // Safety net: release ALL process-level call resources unconditionally. A
    // teardown must never leave the mic/camera foreground service, the native
    // ring, or PiP auto-enter armed — even if currentCall was already null when
    // cleanup ran (e.g. a re-bootstrap dropped the call object before its
    // endCallInternal stopped the FGS → orphaned mic/camera with no visible
    // call). endCallInternal above covers the live-call path; this covers the
    // call-already-gone path. cleanup() only runs when NO call is live on this
    // user (initializeCallManager's adopt-guard returns before cleanup for any
    // active call, isInCall() covering RINGING…RECONNECTING), so this can never
    // tear down a protected call. All three are idempotent (no-op if stopped).
    const keep = getCallKeepService();
    keep.stopCallMediaService();
    keep.stopIncomingCallRing();
    keep.setPipEnabled(false, false);
    keep.exitPip();
    keep.disarmPipOverlay();
    keep.setShowWhenLocked(false);
    // No call told to the system outlives the manager.
    getSystemCall().endAny("manager_cleanup");
    this.pip.reset();
    this.pipIdentities.clear();
    this.pipAvatar?.reset();
    this.videoPausedForBackground = false;
    this.cameraInFlight = null;

    this.clearRingTimeout();
    this.clearConnectTimeout();
    this.clearReconnectTimeout();
    this.clearIceRestartTimeout();
    this.pendingIceCandidates.clear();
    this.recentlyCancelledCallIds.clear();
    this.recentlyDeclinedCallIds.clear();
    // A notice waiting on a word that can no longer come goes on now, against the stack its row
    // was written in (the history writer holds it), never this manager's next account.
    for (const pending of [...this.unsettledRingEnds.values()]) pending.settle();
    this.unsettledRingEnds.clear();
    this.takenElsewhereCallIds.clear();
    this.declinedElsewhereCallIds.clear();
    this.missedHereCallIds.clear();
    this.seatingCallIds.clear();
    this.offersWhileSeating.clear();

    if (this.appStateSub) {
      this.appStateSub.remove();
      this.appStateSub = null;
    }

    if (this.signaling) {
      this.signaling.cleanup();
      this.signaling = null;
    }

    if (this.sfuClient) {
      this.sfuClient.cleanup();
      this.sfuClient = null;
    }

    if (this.webrtcManager) {
      this.webrtcManager.cleanup();
      this.webrtcManager = null;
    }

    // Dispose audio before removeAllListeners so it force-releases the session
    // and detaches its own listeners. endCallInternal above already drove the
    // ENDED reconcile for any live call.
    if (this.audioController) {
      this.audioController.dispose();
      this.audioController = null;
    }

    this.isInitialized = false;
    this.removeAllListeners();

    console.log("[CallManager] Cleaned up");
  }
}

// =============================================================================
// Singleton Instance — lifecycle-root pattern (industry standard)
// =============================================================================
//
// CallManager is intentionally a module-level singleton. This is the industry
// standard for call/WebRTC stacks and is justified for THIS service
// specifically by:
//
//   1. Lifecycle alignment — the manager's lifetime maps 1:1 to user session:
//      cold-start → initializeCallManager → user logout → resetCallManager.
//      Module-level state IS the session state.
//
//   2. Native bridge requirement — CallKit (iOS) and ConnectionService
//      (Android) handlers fire from outside React tree (push notifications,
//      lock-screen taps). They need a global accessor; React context can't
//      reach them. See useAppLifecycle cold-start handler and CallKeepService
//      VoIP push handler.
//
//   3. Intrinsic singleton semantics — one current call per device. The
//      data model (currentCall, callState) has no plural form to motivate
//      a factory pattern.
//
// Sub-services (CallSignaling, WebRTCManager, SFUClient) are NOT module-level
// singletons — they are instance fields of this CallManager, constructed on
// demand, disposed on cleanup. That avoids the service-locator antipattern
// where it isn't justified.
//
// See `src/infrastructure/turn/TurnService.ts` for the contrasting pattern:
// pure service, no lifecycle binding, no native bridge → DI'd via
// CompositionRoot (correct for THAT shape, wrong for this one).

let callManagerInstance: CallManager | null = null;

// The seat is announced, because a screen can be mounted before the manager is
// seated or across a reset (an account teardown) and must follow it:
// capturing the instance once held `null` for a screen mounted in between, and
// a cleaned-up instance for one mounted before. One subscription,
// read in render through `useCallManager` (hooks/useCallManager.ts).
const seatListeners = new Set<() => void>();

/**
 * Why there is no manager for an account, when it is a failure: the error its
 * initialize ended with. Absent (null) and failed are two facts, so a screen
 * that waits for the manager (the Space rejoin route) can tell a manager still
 * coming from one that will not come. Cleared when an initialize starts, and
 * when the manager is reset.
 */
let initFailure: { userId: string; error: Error } | null = null;

/** The initialize error for `userId`'s manager, or null when there is none. */
export function peekCallManagerInitFailure(userId: string): Error | null {
  return initFailure !== null && initFailure.userId === userId ? initFailure.error : null;
}

function setInitFailure(next: { userId: string; error: Error } | null): void {
  if (initFailure === null && next === null) return;
  initFailure = next;
  announceSeat();
}

function announceSeat(): void {
  for (const listener of [...seatListeners]) {
    // One screen's failure must not stop the others hearing it, or break a
    // reset. Logged, never dropped.
    try {
      listener();
    } catch (err) {
      logger.error("call.seat_listener_failed", { error: String(err) });
    }
  }
}

/**
 * Listen for the manager being seated or reset. The listener takes no
 * argument: it reads `peekCallManager()`. Returns the unsubscribe.
 */
export function subscribeCallManager(listener: () => void): () => void {
  seatListeners.add(listener);
  return () => {
    seatListeners.delete(listener);
  };
}

export function getCallManager(config?: CallManagerConfig): CallManager {
  if (!callManagerInstance && config) {
    callManagerInstance = new CallManager(config);
    announceSeat();
  }

  if (!callManagerInstance) {
    throw new Error("CallManager not initialized. Call with config first.");
  }

  return callManagerInstance;
}

/** Returns the live CallManager if one is initialized, else null (never throws). */
export function peekCallManager(): CallManager | null {
  return callManagerInstance;
}

export async function initializeCallManager(config: CallManagerConfig): Promise<CallManager> {
  // A manager is wanted again: an earlier failure is no longer the answer.
  setInitFailure(null);
  const seated = callManagerInstance;
  if (seated && seated.getUserId() === config.userId) {
    // The manager of THIS account is never replaced: replacing it runs cleanup(),
    // which clears the call ids it has marked cancelled/declined, so a call
    // declined from the phone's own surface would ring again.
    //
    // An active call is a PROTECTED resource. A re-init can fire while a call is
    // live — most importantly on a cold-start FROM an incoming call: GrapheneOS
    // (and Doze) aggressively kill the backgrounded process, so the call wakes a
    // FRESH process, seats a CallManager + the RINGING call, and only THEN does
    // the local-first bootstrap finish → setLocalFirstInfra → subscribeInfraChange
    // → GlobalCallOverlay calls here again. Tearing the manager down would run
    // cleanup() → endCallInternal(ERROR), killing the just-seated call (the exact
    // "locked-device call dies / freezes" repro). Adopt the live instance instead:
    // it already owns the in-flight call + WebRTC + signaling on a valid infra.
    //
    // Ready and idle is the same: it already holds this account's subscription
    // (the infra of an account is promoted once and replaced only when the
    // account changes), and its providers (rpc, turn, spaces) are resolved per
    // use. Nothing a rebuild would give it, and the ids above to lose.
    if (seated.isInCall() || seated.isReady()) {
      if (seated.isInCall()) {
        console.warn(
          "[CallManager] initializeCallManager during an active call (same user) — keeping the live instance (no teardown)",
        );
      } else {
        // The invariant above, enforced and not assumed: the subscription must be
        // on the stack standing now. A manager subscribed on another stack hears
        // nothing for its account; move its subscription (a call in flight keeps
        // its own topics, so this is only for an idle manager).
        const stack = tryGetLocalFirstInfra()?.signaling ?? null;
        if (stack !== null && !seated.isSubscribedOn(stack)) {
          logger.warn("call.resubscribe_on_current_stack", { userId: config.userId });
          await seated.resubscribeIncomingCalls();
          if (callManagerInstance !== seated) throw new CallManagerUnseatedError(config.userId);
        }
      }
      seated.updateUserConfig({ displayName: config.displayName, avatarUrl: config.avatarUrl });
      takeHeldFor(seated)();
      return seated;
    }
    // Seated for this account but not up: still subscribing (its initialize is
    // in flight), seated by getCallManager, or its initialize failed and undid
    // itself. Bring THIS one up, do not swap it. initialize() joins a run in
    // flight instead of starting a second, so a swap here would have been the
    // only way to cut the first run short and lose the declines it took from
    // `held`: one manager, one initialize, one owner.
    return seatAndInitialize(seated, config, false);
  }
  // Another account's manager: its call ends cleanly with it, and the declines
  // it held are not this account's (takeHeldDeclines drops them).
  if (seated) seated.cleanup();

  const manager = new CallManager(config);
  callManagerInstance = manager;
  return seatAndInitialize(manager, config, true);
}

/**
 * `initializeCallManager` was cut short: the manager it was bringing up is no
 * longer the seated one, or no longer ready. Two causes, both meaning this
 * manager is gone and nobody is to use it:
 *   - an account teardown (resetCallManager / endCallsForAccountTeardown) ran
 *     while it was subscribing: its account is leaving, so the declines it
 *     held are dropped with it (clearHeldDeclines);
 *   - a manager of ANOTHER account was seated over it (a switch): the declines
 *     it took belonged to the first account and are not the second's to send
 *     (takeHeldDeclines drops them the same way).
 * A re-ask for the SAME account cannot cut it short: that joins this run, or
 * (once ready) is handed the same manager.
 * A caller stops here, it does not carry on with a manager that was cleaned.
 */
export class CallManagerUnseatedError extends Error {
  constructor(userId: string) {
    super(`CallManager for ${userId} was torn down before it finished initializing`);
    this.name = "CallManagerUnseatedError";
  }
}

/**
 * A 1:1 start refused because another start or a call holds the manager (single flight): `CALL_START_IN_PROGRESS` while a start for someone else is being placed,
 * `CALL_ALREADY_ACTIVE` while a call with someone else is live. Read by `code`
 * (`alertCallNotStarted`).
 */
export class CallStartRefusedError extends Error {
  constructor(readonly code: "CALL_START_IN_PROGRESS" | "CALL_ALREADY_ACTIVE") {
    super(`${code}: another call holds the call manager`);
    this.name = "CallStartRefusedError";
  }
}

async function seatAndInitialize(
  manager: CallManager,
  config: CallManagerConfig,
  announce: boolean,
): Promise<CallManager> {
  // Before initialize() subscribes: an invite for a call declined while there was
  // no manager must find it cancelled the moment it can arrive.
  const recordHeld = takeHeldFor(manager);
  // After the held declines are marked, so a subscriber that acts on the seat
  // can never get ahead of them; still before initialize() is awaited.
  // The notification's declines this phone keeps (Android): read from the native ledger beside the
  // seat, never in front of it — the seat and the subscription wait for nothing; the manager judges
  // no invite and no group ring before they are marked (`processIncomingInvite`). iOS: nothing
  // is read, nothing is waited for.
  // MUTATION: not marked — a ring declined while the app was killed rings again (or is missed) when
  //   the app's pull opens it. MUTATION: awaited here — the seat waits for a native read, and a
  //   reset in that gap leaves a subscribed manager nobody holds.
  if (Platform.OS === "android") {
    manager.judgeAfterNotificationDeclines(markNotificationDeclines(manager));
  }
  if (announce) announceSeat();
  try {
    await manager.initialize();
  } catch (error) {
    // Said, not only thrown: a screen waiting for this manager reads it.
    setInitFailure({
      userId: config.userId,
      error: error instanceof Error ? error : new Error(String(error)),
    });
    throw error;
  }
  if (callManagerInstance !== manager || !manager.isReady()) {
    logger.warn("call.initialize_unseated", { userId: config.userId });
    throw new CallManagerUnseatedError(config.userId);
  }
  recordHeld();
  return manager;
}

/**
 * The user ended an incoming call that was not answered, on the phone's own
 * call surface — the entry both platforms use (iOS CallKit, the Android
 * notification's Decline), whether or not a manager exists yet. `account` is the
 * account the push named, when it did.
 *
 * With a manager: its decision (CallManager.declineFromNativeSurface). Without
 * one — the app is still starting — the decline is held for the manager, and
 * queued in the outbox when it can be written to the right account's
 * (declineBeforeManager). The outcome says which: `held` is in memory only.
 */
export async function declineFromNativeSurface(
  callId: string,
  account: string | null = null,
  ring: NativeRing = DIRECT_RING,
): Promise<NativeDeclineOutcome> {
  const manager = callManagerInstance;
  if (manager && account !== null && account !== manager.getUserId()) {
    // The push was for another account than the manager's: not its decline to
    // record. Held under the account it was made under, in memory only: lost if
    // the switch's teardown clears the held declines (clearHeldDeclines) before a
    // manager of that account takes it. Android's notification keeps the decline in
    // its native ledger until it went, and the app replays it; iOS keeps nothing,
    // and CallKit may ring again.
    holdDecline(callId, account, ring);
    logger.warn("call.decline_held_other_account", { callId });
    return "held";
  }
  if (manager) return manager.declineFromNativeSurface(callId, ring);
  return declineBeforeManager(callId, account, ring);
}

/**
 * Take the declines held for `manager`'s account. The ids are marked cancelled
 * HERE and now — before the manager subscribes to incoming calls, so no invite
 * for them is ever seated — and the server work is returned for the caller to
 * start after (declineUnseated records each, and marks it declined).
 */
function takeHeldFor(manager: CallManager): () => void {
  const declines = takeHeldDeclines(manager.getUserId());
  // A group ring's id is not cancelled: the call may ring here again, as a new invitation.
  for (const d of declines) if (d.ring.kind === "direct") manager.markCallIdCancelled(d.callId);
  return () => {
    for (const { callId, ring } of declines) {
      manager.declineUnseated(callId, ring).catch((err: unknown) => {
        logger.error("call.decline_pending_failed", { callId, error: String(err) });
      });
    }
  };
}

/**
 * Mark every Decline Android's notification keeps (`callDeclineLedger.ts`) on `manager`: a 1:1
 * ring's id declined for as long as the ledger holds it, a group ring's decline noted from the
 * moment it was made (it is held only as long as such a ring can ring). One made under another
 * account is not this manager's. A ring posted before the first unlock is opened here, and its
 * real id held.
 */
async function markNotificationDeclines(manager: CallManager): Promise<void> {
  const { listCallDeclines, declinedRingOfEntry, lockedRingOfEntry } =
    await import("../native/callDeclineLedger");
  for (const entry of await listCallDeclines()) {
    const declined = declinedRingOfEntry(entry);
    if (!declined) continue;
    if (declined.account !== null && declined.account !== manager.getUserId()) continue;
    if (declined.ring.kind === "mesh") {
      noteMeshDecline(declined.callId, declined.ring.ringId, declined.account, entry.at);
      continue;
    }
    // A ring posted before the first unlock names its locked id alone: opened now, with this
    // account's ring keys, so its real id is declined before any of its frames is judged.
    // MUTATION: the locked id only — the ring, opened by the app's first pull, rings again.
    const locked = lockedRingOfEntry(entry);
    const callId = locked ? await openedLockedRing(manager, locked) : declined.callId;
    if (callId) manager.holdNotificationDecline(callId);
  }
}

/** The real call id of a ring posted before the first unlock, opened on `manager`'s stack; null if it does not open. */
async function openedLockedRing(manager: CallManager, r: string): Promise<string | null> {
  const infra = tryGetLocalFirstInfra();
  if (!infra || infra.selfUserId() !== manager.getUserId()) return null;
  try {
    const { ringFromWire } = await import("@/data/crypto/v2/ringSeal");
    const opened = await infra.callDoors.openRingSeal(ringFromWire(r));
    return opened && opened.phase === "start" && opened.callKind === "p2p" ? opened.callId : null;
  } catch (err) {
    logger.warn("call.ring_locked_unopened", {
      error: err instanceof Error ? err.name : "unknown",
    });
    return null;
  }
}

let infraWatch: (() => void) | null = null;

/**
 * A decline held for want of infra is taken the moment infra is there, not at
 * the next re-init of the manager: nothing guarantees one (initializeCallManager
 * runs when the overlay's `deviceServing` flips, and the infra of a user is
 * promoted once and replaced only when the user changes). Subscribed on the
 * first hold, for the life of the process.
 */
function watchInfraForHeldDeclines(): void {
  if (infraWatch) return;
  infraWatch = subscribeInfraChange(() => {
    const manager = callManagerInstance;
    const infra = tryGetLocalFirstInfra();
    if (!manager || !infra || infra.selfUserId() !== manager.getUserId()) return;
    takeHeldFor(manager)();
  });
}

export function resetCallManager(): void {
  clearHeldDeclines();
  setInitFailure(null);
  if (callManagerInstance) {
    callManagerInstance.cleanup();
    callManagerInstance = null;
    announceSeat();
  }
}

/**
 * End the live call of `manager` and wait for the end work still out, logging
 * the call that ended. Shared by the two exports below.
 */
async function endLiveCallAndWait(manager: CallManager, userId: string | null): Promise<void> {
  if (userId !== null && manager.getUserId() !== userId) {
    teardownLog.warn("teardown.call_manager_user_mismatch", {
      tearingDown: userId,
      manager: manager.getUserId(),
    });
  }
  const call = manager.isInCall() ? manager.getCurrentCall() : null;
  const startedAt = Date.now();
  const { timedOut } = await manager.endForTeardown();
  if (call) {
    teardownLog.info("teardown.call_ended", {
      callId: call.callId,
      reason: call.endReason,
      waited_ms: Date.now() - startedAt,
      timed_out: timedOut,
    });
  }
}

/**
 * An account is going away from this device: end its live call first, while
 * the infra the end signals ride on still exists, wait for the end work of it
 * and of any call hung up just before, then drop the manager so the next
 * account starts cold. Every path that tears an account down calls
 * this before it stops anything. `userId` only names a mismatch in the log.
 */
export async function endCallsForAccountTeardown(userId: string | null): Promise<void> {
  clearHeldDeclines();
  const manager = callManagerInstance;
  if (!manager) return;
  try {
    await endLiveCallAndWait(manager, userId);
  } finally {
    // Only the instance this ended is reset. A re-init during the wait seated a
    // NEW manager and already cleaned the old one: a second cleanup() would
    // re-run the process-level CallKeep cleanup (media service, ring, PiP)
    // under the replacement's live call.
    if (callManagerInstance === manager) resetCallManager();
  }
}

/**
 * The same end and wait, but the manager STAYS: for a vanish that is not yet
 * committed (it may be refused, pending or never confirmed, and the app then
 * carries on with this account and must still take calls). The call goes — no
 * microphone behind the cover — and the erase that follows resets the manager
 * through `endCallsForAccountTeardown`.
 */
export async function endLiveCallKeepManager(userId: string | null): Promise<void> {
  const manager = callManagerInstance;
  if (!manager) return;
  await endLiveCallAndWait(manager, userId);
}
