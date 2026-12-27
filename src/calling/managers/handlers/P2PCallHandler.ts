/**
 * P2P Call Handler
 * Handles 1:1 peer-to-peer call logic
 */

import { isCalleeDeclined, isCallNotPlaceable } from "@/calling/calleeDeclined";
import { AppState } from "react-native";
import { generateUUID } from "@/shared/uuid";
import { TurnUnavailableError } from "@/infrastructure/turn";
import { RpcError } from "@/infrastructure/sync/types";
import type { UnblockInFlight } from "@/data/repositories/OutboxRepository";
import { logger } from "@/infrastructure/logger";
import { callTag } from "@/infrastructure/logger/callTag";
import { WebRTCManager, ensureMediaPermissions, type IceRestartReason } from "../WebRTCManager";
import { serializeSdpForWire } from "../utils/sdpUtils";
import { newRingTiming, stopwatch } from "../callTiming";
import { getCallKeepService } from "../../native/CallKeepService";
import { getSystemCall } from "../../native/SystemCall";
import { awaitSystemLine, beginSystemLine } from "../../systemLine";
import {
  CONNECT_TIMEOUT_MS,
  ICE_RESTART_DELAY_MS,
  RESTART_OFFER_MAX_ATTEMPTS,
  RESTART_OFFER_RESEND_WAIT_MS,
  RESTART_OFFER_RETRANSMIT_MS,
} from "../constants";
import { oneToOneCaptureConstraints } from "@/calling/media/videoSenderPolicy";
import {
  Call,
  CallState,
  CallType,
  CallDirection,
  CallEndReason,
  CallParticipant,
  CallParticipantRole,
  ParticipantConnectionState,
  CallInvitePayload,
  CallAcceptPayload,
  MediaConstraints,
  type ICECandidatePayload,
} from "../../types/CallTypes";

import type { CallManager } from "../CallManager";
import { sendBestEffort } from "../CallSignaling";

/**
 * The bound inside which a dead signaling socket is replaced (half of it to
 * hear the socket, half to connect its replacement), shorter than the caller's
 * ring timeout: a lock-screen answer waits at most this long for its socket to
 * be proved, and is never held past it.
 */
const CALL_ANSWER_LIVENESS_MS = 4000;

/**
 * A ring was seated here while a placed call waited for a phone call to be put on hold: the
 * ring has the screen, and the start gives way to it. Read by `code`; nothing more is said.
 */
class CallStartOvertakenError extends Error {
  readonly code = "CALL_START_OVERTAKEN";
  constructor() {
    super("A ring arrived while the call was being placed");
    this.name = "CallStartOvertakenError";
  }
}

/**
 * The caller blocks the callee: a block stops the conversation both ways, so
 * the one who blocked cannot ring the one they blocked. Read
 * from this device's own blocks before the call exists — no screen, no
 * CallKit call, no history row, nothing sent. The server refuses the same call
 * with the same code (call-start), should it ever get that far.
 */
class CallBlockedByCallerError extends Error {
  readonly code = "CALL_BLOCKED_BY_CALLER";
  constructor() {
    super("you blocked this user");
    this.name = "CallBlockedByCallerError";
  }
}

/**
 * The caller blocked the callee's CALLS (a `call-block` record): every door handed
 * to the callee is silenced, and the callee's answer goes back through one of them, so the ring
 * would sound on the callee and its answer would be refused. Refused here instead, before the call
 * exists, as a person block is. A fact apart from a person block: the conversation
 * stands, only calls are off, and the person unblocks calls, not the person.
 */
class CallsBlockedByCallerError extends Error {
  readonly code = "CALLS_BLOCKED_BY_CALLER";
  constructor() {
    super("you have blocked calls from this person");
    this.name = "CallsBlockedByCallerError";
  }
}

/**
 * This account unblocked the callee, and the unblock has not landed on the
 * server yet: the server still holds the block and would refuse the call as
 * CALL_BLOCKED_BY_CALLER — "you blocked this user" the moment after the user
 * unblocked. A different fact, told apart, and how far the unblock got:
 * "sending" lands in a moment, "parked" only when the next boot sends it again.
 */
class CallUnblockPendingError extends Error {
  readonly code = "CALL_UNBLOCK_PENDING";
  constructor(readonly unblock: UnblockInFlight) {
    super(`your unblock of this user has not landed yet (${unblock})`);
    this.name = "CallUnblockPendingError";
  }
}

/**
 * How an outgoing call that failed in its setup ends: the callee's "no" is DECLINED, nobody
 * rung for the ring budget is RING_LIMITED (MUTATION: ERROR — the limit reads as a failure),
 * anything else ERROR.
 */
export function endReasonOfSetupFailure(code: string | undefined): CallEndReason {
  if (isCalleeDeclined(code)) return CallEndReason.DECLINED;
  if (code === "RING_BUDGET_SPENT") return CallEndReason.RING_LIMITED;
  return CallEndReason.ERROR;
}

/**
 * P2P Call Handler - manages 1:1 call lifecycle
 */
export class P2PCallHandler {
  private manager: CallManager;
  /** The callee's outstanding request for the caller to offer (requestOffer). */
  private offerRequest: { callId: string } | null = null;

  constructor(manager: CallManager) {
    this.manager = manager;
  }

  // ===========================================================================
  // Outgoing Call
  // ===========================================================================

  /**
   * Initiate an outgoing 1:1 call.
   *
   * Resolves IMMEDIATELY after the optimistic CALLING paint (Bug B) — NOT after
   * TURN/WebRTC/signaling, which run detached in `runOutgoingSetup`. Background
   * setup failures do NOT reject this promise; they surface via the `call:error`
   * event (GlobalCallOverlay "Couldn't connect" Alert) and tear the call down.
   * Callers must not treat resolution as "connected" — watch call state events.
   */
  async initiateCall(conversationId: string, calleeId: string, callType: CallType): Promise<Call> {
    if (this.manager.isInCall()) {
      throw new Error("Already in a call");
    }
    // A block stops calls both ways: refused here, before the
    // call exists, it leaves nothing behind to undo.
    if (await this.manager.blocksUser(calleeId)) throw new CallBlockedByCallerError();
    // MUTATION: not asked — the callee rings, and its answer is refused at our silent door.
    if (await this.manager.blocksCallsOf(calleeId)) throw new CallsBlockedByCallerError();
    const unblock = await this.manager.unblockInFlight(calleeId);
    if (unblock !== null) throw new CallUnblockPendingError(unblock);

    const callId = generateUUID();

    // Resolve BOTH participants' profiles from LOCAL DB (~5ms via the dedicated
    // read connection) — cheap enough to keep before the paint so the call
    // screen shows real names/avatars immediately. The ~1s+ TURN RPC is what we
    // move OFF the critical path (Bug B: optimistic "Calling…").
    const callerId = this.manager.getUserId();
    const [callerProfile, calleeProfile] = await Promise.all([
      this.manager.resolveUserProfile(callerId),
      this.manager.resolveUserProfile(calleeId),
    ]);

    const participants = new Map<string, CallParticipant>();
    // Caller (self) — local user is HOST of an outgoing 1:1.
    participants.set(callerId, {
      userId: callerId,
      displayName: callerProfile.displayName ?? this.manager.getDisplayName(),
      avatarUrl: callerProfile.avatarUrl ?? this.manager.getAvatarUrl(),
      avatarEncryptionKey: callerProfile.avatarEncryptionKey,
      isUserAvatar: callerProfile.isUserAvatar,
      role: CallParticipantRole.HOST,
      connectionState: ParticipantConnectionState.CONNECTED,
      isAudioMuted: false,
      isVideoEnabled: callType === CallType.VIDEO,
      isScreenSharing: false,
      isSpeaking: false,
      audioLevel: 0,
      joinedAt: Date.now(),
    });
    // Callee — PENDING state until they accept. Honest video state: OFF until a
    // live remote video track (track:added) or an explicit media_state proves
    // it on. The callee hasn't even answered yet, and on a background answer
    // their camera is deferred — an optimistic `callType === VIDEO` here renders
    // them as "camera on" with a black frame.
    participants.set(calleeId, {
      userId: calleeId,
      displayName: calleeProfile.displayName,
      avatarUrl: calleeProfile.avatarUrl,
      avatarEncryptionKey: calleeProfile.avatarEncryptionKey,
      isUserAvatar: calleeProfile.isUserAvatar,
      role: CallParticipantRole.PARTICIPANT,
      connectionState: ParticipantConnectionState.CONNECTING,
      isAudioMuted: false,
      isVideoEnabled: false,
      isScreenSharing: false,
      isSpeaking: false,
      audioLevel: 0,
      joinedAt: Date.now(),
    });

    // Told to the system's call stack before the call exists (Android). With no other call live
    // nothing waits: "Calling…" paints in the same turn as before. With a phone call live the
    // call waits for it to be put on hold; refused, it throws by name before the call exists —
    // no screen, no history row, nothing rung.
    const video = callType === CallType.VIDEO;
    const line = beginSystemLine(callId, "dialing", { video, speaker: video });
    if (line?.otherCallLive) {
      await awaitSystemLine(callId, line);
      // A ring seated here while the hold was asked for has the screen now: this start gives
      // way to it, and its system call goes.
      // MUTATION: not asked — the new call overwrites the ringing one.
      if (this.manager.isInCall()) {
        getSystemCall().end(callId);
        throw new CallStartOvertakenError();
      }
    }

    const call = this.manager.createCallObject({
      callId,
      conversationId,
      callType,
      direction: CallDirection.OUTGOING,
      callerId,
      calleeId,
      isGroupCall: false,
      participants,
    });

    // Paint "Calling…" NOW — before the TURN RPC / WebRTC / signaling. The
    // overlay repaint is synchronous off updateCallState.
    this.manager.setCurrentCall(call);
    this.manager.updateCallState(CallState.CALLING);

    // TURN preflight + WebRTC + invite run in the BACKGROUND (detached). Failures
    // no longer throw to the caller (the call is already painted) — they surface
    // VISIBLY via call:error → GlobalCallOverlay "Couldn't connect" Alert, then
    // tear down via endCallInternal. Relay-only invariant preserved: a TURN
    // failure still ABORTS the call (never STUN-only).
    void this.runOutgoingSetup(call, callId, conversationId, calleeId, callType);

    return call;
  }

  /**
   * Background setup for an outgoing 1:1 call (Bug B). Runs after the optimistic
   * CALLING paint. On any failure, surfaces visibly + tears down — it must NOT
   * leave a half-open call, and must NOT be silent (no-fallback rule).
   *
   * The ring is the callee's stored deposit, sent through their
   * contact door after the offer is gathered: there is no server call to start,
   * and a hang-up before it went out sends nothing at all. One hung up after it
   * went out ends it with `call.cancel` (stored, `r` phase end), by the
   * teardown's own end frames.
   */
  private async runOutgoingSetup(
    call: Call,
    callId: string,
    conversationId: string,
    calleeId: string,
    callType: CallType,
  ): Promise<void> {
    const isStillCurrent = () => this.manager.getCurrentCall()?.callId === call.callId;
    // Where the time to the ring goes, logged once whatever the setup's end
    // (`call.setup_timing`). Stamps only: nothing here waits.
    const watch = stopwatch();
    const ringTiming = newRingTiming();
    const timing: Record<string, number | null> = {
      turn_ms: null,
      permissions_ms: null,
      media_ms: null,
      gather_ms: null,
      offer_ms: null,
    };
    let outcome: "rung" | "hung_up" | "failed" = "hung_up";
    try {
      // Pre-flight TURN — relay-only: a failure aborts the call (no STUN-only). The call takes
      // its own credential here, never another call's.
      const turnCheck = await this.manager.getTurnService().ensureFresh(callId);
      timing.turn_ms = watch.lap();
      if (!turnCheck.ok) {
        throw new TurnUnavailableError(turnCheck.reason, turnCheck.cause);
      }
      if (!isStillCurrent()) return; // user hung up the CALLING screen mid-setup

      // Media permission gate (mic always, camera for VIDEO) — BEFORE the
      // ring trigger. Same cannot-proceed class as the TURN preflight: a
      // first-time caller may sit on the OS permission dialog indefinitely
      // (or deny it), and the callee must not be ringing during that. Denial
      // throws an actionable error (catch below → call:error →
      // "Open Settings" alert → teardown).
      await ensureMediaPermissions(callType);
      if (!isStillCurrent()) return; // hung up while the permission dialog was up

      // Who can be rung, before the camera, the connection or the offer: no ring key
      // (`RING_KEY_MISSING`) or no door (`AWAITING_DOOR`) is "Can't call right now".
      await this.manager.requireRingable(callId, calleeId);
      timing.permissions_ms = watch.lap();
      if (!isStillCurrent()) return;

      await this.initializeWebRTC(callType);
      timing.media_ms = watch.lap();

      const signaling = this.manager.getSignaling();
      if (!signaling) throw new Error("Signaling not initialized");

      signaling.setPeer(callId, calleeId);

      const webrtcManager = this.manager.getWebRTCManager();
      if (!webrtcManager) throw new Error("WebRTC manager not initialized");

      // Caller = IMPOLITE peer (perfect negotiation): on glare it ignores the
      // colliding remote offer; the callee (polite) rolls back.
      // The connection and its ICE gathering (to complete, relay only), then the offer: split
      // at the gathering's end as the connection reports it.
      let gatheredAt: number | null = null;
      const onGathered = ({ peerId }: { peerId: string }) => {
        if (peerId === calleeId && gatheredAt === null) gatheredAt = Date.now();
      };
      webrtcManager.on("ice:gathering_complete", onGathered);
      const connectAt = Date.now();
      let offer: RTCSessionDescriptionInit;
      try {
        await webrtcManager.createPeerConnection(calleeId, { polite: false });
        offer = await webrtcManager.createOffer(calleeId);
      } finally {
        webrtcManager.off("ice:gathering_complete", onGathered);
      }
      const offeredAt = Date.now();
      const splitAt: number = gatheredAt ?? offeredAt;
      timing.gather_ms = splitAt - connectAt;
      timing.offer_ms = offeredAt - splitAt;

      // Hung up before the ring went out: nothing is sent.
      if (!isStillCurrent()) return;

      const invitePayload: CallInvitePayload = {
        callId,
        conversationId,
        callerId: this.manager.getUserId(),
        callerName: this.manager.getDisplayName(),
        callerAvatar: this.manager.getAvatarUrl(),
        callType,
        isGroupCall: false,
        sdpOffer: serializeSdpForWire(offer),
        timestamp: Date.now(),
      };

      await signaling.sendInviteToUser(calleeId, invitePayload, ringTiming);
      outcome = "rung";

      // Hung up while the ring was being sealed and sent: the hang-up's own end frame ended
      // the devices rung before it and stopped the ring, and the ring ended the ones it rang
      // since (`CallSignaling.ring`) — nothing is owed here. MUTATION: a
      // `sendCancel` here — the context is gone by now, and it throws.
      if (!isStillCurrent()) {
        outcome = "hung_up";
        logger.info("call.outgoing_ring_ended_by_hang_up", { callId });
        return;
      }

      this.manager.startRingTimeout();
      console.log("[P2PCallHandler] Emitting call:started event");
      this.manager.emit("call:started", call);
    } catch (error) {
      outcome = isStillCurrent() ? "failed" : "hung_up";
      // Hung up during setup: the teardown already ran, and what failed after
      // it (a capture released unused, a send into a closed call) failed for a
      // call that no longer exists — nothing to surface, nothing to tear down.
      if (!isStillCurrent()) {
        logger.info("call.outgoing_setup_stopped_after_end", { callId, error: String(error) });
        return;
      }
      // CALL_DECLINED_BY_RECIPIENT (callee blocks calls), CALL_BLOCKED_BY_CALLER
      // (the caller blocks the callee) and a call that cannot be placed now
      // (no ring key, no door) are EXPECTED outcomes surfaced to the user via the
      // overlay Alert — not bugs. Logged at info so they don't read as a crash;
      // everything else stays a real error.
      const code = (error as { code?: string } | null)?.code;
      if (
        isCalleeDeclined(code) ||
        isCallNotPlaceable(code) ||
        code === "CALL_BLOCKED_BY_CALLER" ||
        code === "RING_BUDGET_SPENT"
      ) {
        console.log("[P2PCallHandler] Outgoing call not connected:", (error as Error).message);
      } else {
        console.error("[P2PCallHandler] Outgoing call setup failed:", error);
      }
      // Emit call:error BEFORE teardown so the overlay's handler sees the call
      // in CALLING state.
      this.manager.emit("call:error", {
        call: this.manager.getCurrentCall(),
        error: error as Error,
      });
      // The callee not accepting calls is its answer, not a failure: named
      // apart from an error in the call's end. A spent ring
      // budget is a limit, named as one.
      await this.manager.endCallInternal(endReasonOfSetupFailure(code));
    } finally {
      // Counts and times only: no id of the call, the person or a device.
      logger.info("call.setup_timing", {
        outcome,
        ...timing,
        link_ms: ringTiming.link_ms,
        devices: ringTiming.devices,
        per_device: ringTiming.per_device,
        total_ms: watch.total(),
      });
    }
  }

  /**
   * The call `callId` became a mesh call: this
   * handler lets go of it and the mesh handler takes it, connection included.
   * Its listeners on the WebRTC manager go (this handler is their only owner)
   * and its own timers stop; nothing is closed and nothing is sent. No 1:1 path
   * calls this: a 1:1 call nobody adds to runs exactly as before.
   */
  releaseToMesh(callId: string): void {
    if (this.manager.getCurrentCall()?.callId !== callId) {
      throw new Error("[P2PCallHandler] not the call to release");
    }
    this.manager.getWebRTCManager()?.removeAllListeners();
    this.offerRequest = null;
  }

  // ===========================================================================
  // Incoming Call
  // ===========================================================================

  /**
   * Accept an incoming 1:1 call
   */
  async acceptCall(callId: string): Promise<void> {
    const currentCall = this.manager.getCurrentCall();
    if (!currentCall || currentCall.callId !== callId) {
      throw new Error("No matching incoming call to accept");
    }

    if (currentCall.state !== CallState.RINGING) {
      throw new Error("Call is not in ringing state");
    }

    // Auto-reject + teardown for accept-side preflight failures: the caller
    // must learn immediately rather than ringing out — staying RINGING leaves
    // both sides in limbo.
    const rejectAndEnd = async (): Promise<void> => {
      this.manager.clearRingTimeout();
      const signaling = this.manager.getSignaling();
      if (signaling) {
        try {
          await signaling.sendReject({
            callId,
            conversationId: currentCall.conversationId,
            rejecterId: this.manager.getUserId(),
            reason: CallEndReason.ERROR,
            timestamp: Date.now(),
          });
        } catch (err) {
          // Local teardown must run regardless — a failed reject send must
          // not leave THIS side stuck RINGING (the caller self-heals via its
          // ring timeout).
          console.warn("[P2PCallHandler] sendReject failed (continuing teardown):", err);
        }
      }
      await this.manager.endCallInternal(CallEndReason.ERROR);
    };

    // Media permission gate (mic always, camera for VIDEO) — FIRST, before
    // the TURN preflight: an unbounded user-interactive wait (the OS
    // permission dialog) must precede TTL-bound network preflights, and a
    // denial must not burn a TURN fetch. Denial → auto-reject + actionable
    // error (the call:error handler shows "Open Settings").
    // The ring timeout stays armed through the unbounded awaits below (the
    // permission dialog can outlive the ring window). If it fires mid-accept,
    // endCallInternal nulls currentCall — every step after an await must
    // re-check or it would resurrect a dead call (orphaned WebRTCManager
    // holding the mic, sendAccept for a finished call).
    const isStillCurrent = () => this.manager.getCurrentCall()?.callId === callId;

    try {
      await ensureMediaPermissions(currentCall.callType);
    } catch (err) {
      // Emit BEFORE teardown so the overlay handler still sees the call.
      this.manager.emit("call:error", { call: currentCall, error: err as Error });
      await rejectAndEnd();
      throw err;
    }
    if (!isStillCurrent()) {
      console.log("[P2PCallHandler] Accept aborted — call ended during permission gate");
      return;
    }

    // The answer is told to the system's call stack (Android), beside the TURN check and the
    // socket proof: with no other call live nothing waits for it (the audio session joins the
    // word). After the permission gate, so no system call stands while its dialog is up.
    const video = currentCall.callType === CallType.VIDEO;
    const line = beginSystemLine(callId, "answering", { video, speaker: video });
    try {
      // Pre-flight TURN check before accepting. Throws TurnUnavailableError so
      // the accept caller (CallKit handler / UI) surfaces a user-visible Alert.
      // The call's own credential: an app the ring started mints it here.
      const turnCheck = await this.manager.getTurnService().ensureFresh(currentCall.callId);
      if (!turnCheck.ok) {
        await rejectAndEnd();
        throw new TurnUnavailableError(turnCheck.reason, turnCheck.cause);
      }
      if (!isStillCurrent()) {
        console.log("[P2PCallHandler] Accept aborted — call ended during TURN preflight");
        return;
      }

      // The claim and the answer go out on the signaling socket, which a phone
      // that slept may have lost without knowing it. Prove it, bounded: the
      // answer is never held past the bound, whatever the verdict. Before the
      // CONNECTING transition, so the 20 s connect deadline does not run on it.
      if (!(await this.manager.proveSignalingAlive(CALL_ANSWER_LIVENESS_MS))) {
        logger.warn("call.answer_socket_unproven", { callId });
      }
      if (!isStillCurrent()) {
        console.log("[P2PCallHandler] Accept aborted — call ended during the socket proof");
        return;
      }

      // A phone call is live: the call connects only once the system has put it on hold. Not
      // held, it throws by name: the call keeps ringing (the ring timeout stays armed), nothing
      // is sent, and the user can end the other call and answer again.
      if (line?.otherCallLive) {
        try {
          await awaitSystemLine(callId, line);
        } catch (error) {
          // The ring ended while the hold was asked for (its end refuses the word): nothing to
          // say, the call is over.
          // MUTATION: thrown on — "End your other call to answer." for a ring that is gone.
          if (!isStillCurrent()) {
            console.log(
              "[P2PCallHandler] Accept aborted — call ended while the other call was held",
            );
            return;
          }
          throw error;
        }
        if (!isStillCurrent()) {
          console.log("[P2PCallHandler] Accept aborted — call ended while the other call was held");
          return;
        }
      }
    } catch (error) {
      // Every way out between the begin and CONNECTING ends the system call too: a phone call
      // must never stay held under a call that still rings. (A no-op where it already ended.)
      if (line) getSystemCall().end(callId);
      throw error;
    }

    this.manager.clearRingTimeout();
    this.manager.updateCallState(CallState.CONNECTING);
    // Claim the call on the server now, alongside the setup below; the accept
    // waits for it (sendAnswer).
    void this.manager.claimAnswer(currentCall);

    // Bind the E2EE signaling context at ACCEPT time. A
    // VoIP-push-seated call (lock-screen answer) reaches here before the WS
    // invite ever ran SignalingHandler's setPeer — and publishToCall now
    // throws without a peer context instead of leaking plaintext, which
    // would kill every push-first answered call at sendAccept. Both calls
    // are idempotent with the later WS-invite setup.
    {
      const signaling = this.manager.getSignaling();
      if (signaling) signaling.setPeer(callId, currentCall.callerId);
    }

    try {
      // Initialize WebRTC if not already done
      let webrtcManager = this.manager.getWebRTCManager();
      if (!webrtcManager) {
        await this.initializeWebRTC(currentCall.callType);
        webrtcManager = this.manager.getWebRTCManager();
      }

      if (!webrtcManager) {
        throw new Error("Failed to initialize WebRTC");
      }
      if (!isStillCurrent()) {
        console.log("[P2PCallHandler] Accept aborted — call ended during WebRTC init");
        webrtcManager.cleanup();
        this.manager.setWebRTCManager(null);
        return;
      }

      // Create peer connection
      const peerId = currentCall.callerId;
      // Callee = POLITE peer (perfect negotiation): on glare it rolls back
      // its own in-flight offer and accepts the caller's.
      await webrtcManager.createPeerConnection(peerId, { polite: true });

      // Perfect-negotiation ordering: createAnswer is only valid once the
      // remote OFFER has been set (signalingState === have-remote-offer). The
      // offer arrives with the WS signaling invite, which can land AFTER the
      // VoIP push that created this call (a lock-screen answer routinely races
      // ahead of the WS reconnect, so _pendingOffer is still empty here). If the
      // offer is present, answer now; otherwise DEFER — mark the answer pending
      // and let processIncomingInvite drive completeDeferredAnswer when the
      // offer-carrying invite lands. Answering without the offer is exactly what
      // produced "createAnswer in a state other than have-remote-offer".
      const storedOffer = (currentCall as Call & { _pendingOffer?: string })._pendingOffer;
      if (storedOffer) {
        await webrtcManager.setRemoteDescription(peerId, JSON.parse(storedOffer));
        // Process any ICE candidates that arrived before we were ready
        await this.manager.processQueuedIceCandidates(peerId);
        if (await this.sendAnswer(currentCall, peerId)) {
          console.log("[P2PCallHandler] Call accepted:", callTag(callId));
        }
      } else {
        (currentCall as Call & { _answerPending?: boolean })._answerPending = true;
        // Bound the wait so a never-arriving offer ends the call instead of
        // hanging in CONNECTING (reuses the ring timeout window).
        this.manager.startRingTimeout();
        console.log("[P2PCallHandler] Accept deferred — awaiting remote offer:", callTag(callId));
      }
    } catch (error) {
      // Ended while accepting (hung up, ring timeout, answered elsewhere): the
      // teardown already ran, and ending "the current call" from here would end
      // whichever call is current now — possibly a newer one.
      if (!isStillCurrent()) {
        logger.info("call.accept_stopped_after_end", { callId });
        return;
      }
      console.error("[P2PCallHandler] Failed to accept call:", error);
      // Surface BEFORE teardown so the overlay's call:error handler sees the
      // call (and can branch on media_permission_denied → "Open Settings").
      // This is the single call:error emit for the accept path — the WebRTC
      // layer throws-only (no emit) to avoid the double-emit class.
      this.manager.emit("call:error", {
        call: this.manager.getCurrentCall(),
        error: error as Error,
      });
      await this.manager.endCallInternal(CallEndReason.ERROR);
      throw error;
    }
  }

  /**
   * Create + send the SDP answer. The caller MUST have already
   * setRemoteDescription with the offer (have-remote-offer) — guaranteed by
   * acceptCall / completeDeferredAnswer. False when this device lost the
   * claim to the call and sent nothing; the call has ended here.
   */
  private async sendAnswer(currentCall: Call, peerId: string): Promise<boolean> {
    // Not before this device holds the call: a claim that lost has
    // already ended it here, and its accept must not reach the caller.
    if (!(await this.manager.claimAnswer(currentCall))) return false;
    const webrtcManager = this.manager.getWebRTCManager();
    if (!webrtcManager) {
      throw new Error("WebRTC not initialized");
    }
    const answer = await webrtcManager.createAnswer(peerId);
    const signaling = this.manager.getSignaling();
    if (!signaling) {
      throw new Error("Signaling not initialized");
    }
    const acceptPayload: CallAcceptPayload = {
      callId: currentCall.callId,
      conversationId: currentCall.conversationId,
      accepterId: this.manager.getUserId(),
      sdpAnswer: serializeSdpForWire(answer),
      timestamp: Date.now(),
    };
    await signaling.sendAccept(acceptPayload);
    (currentCall as Call & { _acceptSent?: CallAcceptPayload })._acceptSent = acceptPayload;
    return true;
  }

  /**
   * The caller is still inviting a call this device has answered: it never got
   * the answer. Signaling is ephemeral, so an answer published while the
   * caller's socket was down is lost, and the caller retransmits its invite
   * for as long as it is waiting — the SIP rule (RFC 3261 §13.3.1.4): a
   * retransmitted INVITE is met with the final response again. The same answer
   * is sent again, sealed afresh (it carries the key-confirmation proof until the caller
   * has read one), and the connect deadline restarts: the caller can only
   * begin to connect now.
   */
  async resendAnswer(callId: string): Promise<void> {
    const call = this.manager.getCurrentCall() as
      (Call & { _acceptSent?: CallAcceptPayload }) | null;
    if (!call || call.callId !== callId || call.state !== CallState.CONNECTING) return;
    const accept = call._acceptSent;
    if (!accept) return;
    const signaling = this.manager.getSignaling();
    if (!signaling) return;
    logger.info("call.answer_resent", { callId });
    this.manager.startConnectTimeout();
    await signaling.sendAccept(accept);
  }

  /**
   * Drive a deferred answer once the remote offer finally arrives — the user
   * accepted (via CallKit) before the WS signaling invite carrying the SDP
   * landed, so acceptCall marked the answer pending. Called from
   * CallManager.processIncomingInvite when it reconciles the offer onto the
   * existing call. Idempotent: no-ops unless an answer is genuinely pending.
   */
  async completeDeferredAnswer(offerJson: string): Promise<void> {
    const currentCall = this.manager.getCurrentCall();
    if (!currentCall) return;
    const ext = currentCall as Call & { _answerPending?: boolean };
    if (!ext._answerPending) return;
    ext._answerPending = false;
    this.manager.clearRingTimeout();
    const peerId = currentCall.callerId;
    try {
      const webrtcManager = this.manager.getWebRTCManager();
      if (!webrtcManager) {
        throw new Error("WebRTC not initialized");
      }
      await webrtcManager.setRemoteDescription(peerId, JSON.parse(offerJson));
      await this.manager.processQueuedIceCandidates(peerId);
      if (await this.sendAnswer(currentCall, peerId)) {
        console.log("[P2PCallHandler] Deferred answer sent:", callTag(currentCall.callId));
      }
    } catch (error) {
      // Same as acceptCall: a failure of a call that already ended ends nothing.
      if (!this.manager.isLive(currentCall)) return;
      console.error("[P2PCallHandler] Failed to complete deferred answer:", error);
      await this.manager.endCallInternal(CallEndReason.ERROR);
    }
  }

  // ===========================================================================
  // WebRTC Initialization
  // ===========================================================================

  /**
   * Initialize WebRTC manager for P2P calls
   */
  async initializeWebRTC(callType: CallType): Promise<void> {
    const callId = this.manager.getCurrentCall()?.callId ?? null;
    if (callId === null) throw new Error("[P2PCallHandler] no call to set WebRTC up for");
    // The credential the pre-flight bound to this call: the same one, never another
    // call's. Throws TurnUnavailableError when there is none — relay only, or no call.
    const webrtcConfig = await this.manager.getTurnService().getWebRTCConfig(callId);

    // Construct per-call WebRTC manager (instance field of CallManager;
    // disposed on call end via CallManager.cleanup).
    const webrtcManager = new WebRTCManager(webrtcConfig, callId);
    // Decided and marked BEFORE the manager is visible to CallManager: an
    // AppState→active edge during the awaits below must find the camera
    // deferred, or its resume is dropped for good.
    const deferVideo = callType === CallType.VIDEO && AppState.currentState !== "active";
    if (deferVideo) webrtcManager.markVideoDeferred();
    this.manager.setWebRTCManager(webrtcManager);
    this.setupWebRTCHandlers(webrtcManager);

    // Camera capture is blocked while the app is backgrounded (iOS has no
    // camera background mode; Android 14+ needs a camera-typed foreground
    // service). A VIDEO call accepted/initiated from the background must start
    // AUDIO-ONLY and DEFER the camera — acquiring it backgrounded yields a
    // "live" but black track that the OS never restarts on foreground. The
    // deferral is satisfied by CallManager's AppState→active handler, which
    // runs addVideoTrack() (camera acquire + perfect-negotiation renegotiation)
    // once the app is foregrounded.
    const constraints: MediaConstraints = {
      audio: true,
      video:
        callType === CallType.VIDEO && !deferVideo
          ? // Fixed for the call; the wire side is libwebrtc's own
            // adaptation under the sender policy (applyVideoSenderPolicy).
            oneToOneCaptureConstraints()
          : false,
    };

    // Start the Android camera/mic foreground service BEFORE getUserMedia so
    // capture survives backgrounding (Android 14+ kills bg mic/camera without a
    // matching-typed FGS running first; the app is foregrounded now — outgoing,
    // or the incoming trampoline brought it up — so the start is permitted).
    // Camera type only when actually capturing video now; a deferred-camera call
    // upgrades the FGS on foreground video-resume (CallManager.resumeDeferredVideo).
    // No-op on iOS (CallKit owns the audio session).
    getCallKeepService().startCallMediaService({
      isVideo: callType === CallType.VIDEO && !deferVideo,
    });

    const localStream = await webrtcManager.initializeLocalMedia(constraints);
    if (deferVideo) {
      console.log("[P2PCallHandler] Camera deferred (app backgrounded) — starts on foreground");
    }
    this.manager.emit("call:local_stream", localStream);
  }

  /**
   * Setup WebRTC event handlers
   */
  private setupWebRTCHandlers(webrtcManager: WebRTCManager): void {
    const signaling = this.manager.getSignaling();

    webrtcManager.on("ice:candidate", ({ peerId, candidate }) => {
      const currentCall = this.manager.getCurrentCall();
      if (!currentCall || !signaling) return;

      sendBestEffort(
        "ice_candidate",
        this.sendCandidate({
          callId: currentCall.callId,
          conversationId: currentCall.conversationId,
          senderId: this.manager.getUserId(),
          candidate: JSON.stringify(candidate.toJSON()),
          sdpMid: candidate.sdpMid || undefined,
          sdpMLineIndex: candidate.sdpMLineIndex || undefined,
          timestamp: Date.now(),
        }),
      );
    });

    webrtcManager.on("connection:state_changed", ({ peerId, state }) => {
      console.log(`[P2PCallHandler] Connection state for ${peerId}: ${state}`);

      const currentCall = this.manager.getCurrentCall();
      if (!currentCall) return;

      if (state === "connected") {
        if (
          currentCall.state === CallState.CONNECTING ||
          currentCall.state === CallState.RECONNECTING
        ) {
          // The FIRST connection only. A reconnect resumes the same call, and
          // moving this forward made the recorded duration count only the time
          // since the last network blip — seconds in the history for a call of
          // minutes. The on-screen timer was already continuous; this is the value that gets persisted.
          const first = currentCall.connectedAt == null;
          currentCall.connectedAt ??= Date.now();
          this.manager.updateCallState(CallState.CONNECTED);
          // A ring answered here is the account's answer only now that it connected: the caller
          // bound it. Its other devices are told now, not when the answer was sent.
          // MUTATION: not told — a sibling the caller's ring end stopped keeps a missed call.
          if (first && currentCall.direction === CallDirection.INCOMING) {
            this.manager.getSignaling()?.ownAnswerConnected(currentCall.callId);
          }
        }
        // Reset ICE restart attempts on successful connection
        webrtcManager.resetIceRestartAttempts(peerId);
        this.manager.clearReconnectTimeout();
        this.manager.clearIceRestartTimeout();
        // Cap the video sender for mobile/relay budgets (no-op on voice).
        void webrtcManager.applyVideoSenderPolicy(peerId);
      } else if (state === "disconnected") {
        this.manager.updateCallState(CallState.RECONNECTING);
        // The media path dropped, and the network change behind that has
        // usually taken the signaling socket with it — while it still reads
        // "connected". The restart below goes over that socket.
        this.manager.checkSignalingLiveness();
        // Try ICE restart first before full reconnect timeout
        this.attemptIceRestart(peerId);
      } else if (state === "failed") {
        // Recoverable while a restart is left — not an error yet. Only giving
        // up is one, reported before the teardown so the overlay still sees
        // the call (a call still setting up shows "Couldn't connect").
        if (webrtcManager.canAttemptIceRestart(peerId)) {
          logger.info("call.connection_failed_recoverable", {
            callId: this.manager.getCurrentCall()?.callId ?? null,
          });
          // A call still setting up: its connect deadline makes room for this
          // restart, on both sides (the caller leaves it to the callee, and its
          // deadline had cut it off as it began).
          this.manager.extendConnectTimeoutForRestart();
          this.attemptIceRestart(peerId);
        } else {
          this.manager.emit("call:error", {
            call: this.manager.getCurrentCall(),
            error: new Error("WebRTC connection failed"),
          });
          this.manager.endCallInternal(CallEndReason.CONNECTION_FAILED);
        }
      }
    });

    // Handle ICE restart needed signal from quality monitoring
    webrtcManager.on("ice:restart_needed", ({ peerId }) => {
      const currentCall = this.manager.getCurrentCall();
      // Quality is sampled every few seconds and stays poor for a while. One
      // restart at a time: while one is scheduled, a new request would push it
      // back (attemptIceRestart re-arms its delay) — for as long as quality
      // stayed poor, it never ran — and while its offer is out, it would stack
      // another offer on the last.
      // And within its own limit (WebRTCManager.qualityRestarts).
      const stable = webrtcManager.getPeerConnection(peerId)?.signalingState === "stable";
      const scheduled = this.manager.hasIceRestartTimeout();
      if (
        currentCall?.state === CallState.CONNECTED &&
        stable &&
        !scheduled &&
        webrtcManager.canAttemptIceRestart(peerId, "quality")
      ) {
        console.log(`[P2PCallHandler] Quality-triggered ICE restart for ${peerId}`);
        this.attemptIceRestart(peerId, "quality");
      }
    });

    // Start quality monitoring for P2P calls
    webrtcManager.startQualityMonitoring();

    // Mid-call renegotiation (perfect negotiation): fires when tracks change
    // after the initial handshake — the audio→video upgrade path. The INITIAL
    // negotiation rides the invite/accept envelopes, so skip until a remote
    // description exists (addTrack during setup also fires this event).
    webrtcManager.on("negotiation:needed", ({ peerId }) => {
      void (async () => {
        const currentCall = this.manager.getCurrentCall();
        const sig = this.manager.getSignaling();
        if (!currentCall || !sig || currentCall.isGroupCall) return;
        const pc = webrtcManager.getPeerConnection(peerId);
        // Skip during the initial handshake (rides invite/accept) AND any
        // non-stable window: a bridge-delayed addTrack event landing
        // mid-accept (have-remote-offer) would createOffer in the wrong
        // state, throw, and surface a spurious "Couldn't connect". Every
        // legitimate upgrade renegotiates from stable.
        if (!pc || !pc.remoteDescription || pc.signalingState !== "stable") return;
        if (currentCall.direction === CallDirection.INCOMING) {
          await this.requestOffer(currentCall, peerId);
          return;
        }
        const offer = await webrtcManager.renegotiate(peerId);
        if (!offer) return;
        await sig.sendOffer(
          currentCall.callId,
          currentCall.conversationId,
          serializeSdpForWire(offer),
        );
        console.log(`[P2PCallHandler] Renegotiation offer sent for ${peerId}`);
      })().catch(err => {
        console.error("[P2PCallHandler] Renegotiation failed:", err);
      });
    });

    webrtcManager.on("track:added", ({ peerId, stream }) => {
      this.manager.emit("call:remote_stream", { userId: peerId, stream });

      // Update participant
      const currentCall = this.manager.getCurrentCall();
      if (currentCall) {
        const participant = currentCall.participants.get(peerId);
        if (participant) {
          participant.videoStream = stream;
          participant.connectionState = ParticipantConnectionState.CONNECTED;
          // A live remote video track IS proof the peer is sending video — keep
          // participant.isVideoEnabled consistent with the track-driven store so
          // a later participant_joined payload that omits the field can't flip
          // the view back to "camera off" while video is actually flowing.
          if ((stream as { getVideoTracks?: () => unknown[] })?.getVideoTracks?.()?.length) {
            participant.isVideoEnabled = true;
          }
        }
      }
    });

    webrtcManager.on("error", ({ peerId, error }) => {
      console.error("[P2PCallHandler] WebRTC error:", error);
      this.manager.emit("call:error", { call: this.manager.getCurrentCall(), error });
    });
  }

  /**
   * The callee needs a renegotiation (its camera came on) and asks the caller
   * to offer, rather than offering itself.
   *
   * Once a call is set up only the caller offers — the ICE restart rule, for
   * the same reason. A callee offer can cross a caller offer (a restart after a
   * network drop), and the callee, the polite side, then rolls its own back.
   * On iOS that rollback left the phone sending no audio for the rest of the
   * call. Asked instead, the caller offers what the
   * callee now sends and the callee only ever answers.
   *
   * Signaling is not stored, so the request is sent again every few seconds
   * until an offer arrives (`offerArrived`) or the call ends; sent only while
   * the call is connected — a restart in progress brings its own offer.
   */
  private async requestOffer(call: Call, peerId: string): Promise<void> {
    // A new need REPLACES the request outstanding, never waits on it: the
    // connection re-fires `negotiationneeded` once an offer settles, and that
    // event can reach here before the offer's own `offerArrived` does — which
    // would then clear the request just made, and nothing would ask again.
    // The replaced loop stops on its own identity check.
    const request = { callId: call.callId };
    this.offerRequest = request;
    for (let attempt = 1; attempt <= RESTART_OFFER_MAX_ATTEMPTS; attempt++) {
      if (this.offerRequest !== request || !this.manager.isLive(call)) return;
      const sig = this.manager.getSignaling();
      const kinds = this.manager.getWebRTCManager()?.sendingKinds(peerId) ?? [];
      if (sig && this.manager.getCurrentCall()?.state === CallState.CONNECTED) {
        try {
          await sig.sendRenegotiateRequest(call.callId, call.conversationId, kinds);
          logger.info("call.offer_requested", { callId: call.callId, kinds, attempt });
        } catch (err) {
          logger.warn("call.offer_request_failed", {
            callId: call.callId,
            attempt,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      await new Promise(resolve => setTimeout(resolve, RESTART_OFFER_RETRANSMIT_MS));
    }
    if (this.offerRequest === request) {
      this.offerRequest = null;
      logger.warn("call.offer_request_unanswered", { callId: call.callId });
    }
  }

  /**
   * An offer from the caller was answered: whatever the callee asked for rode
   * it, or will be asked for again — the connection fires `negotiationneeded`
   * once more if the need outlived it.
   */
  offerArrived(asked: object | null): void {
    // Only the request that was out when this offer came in: a newer one was
    // made after it and is still owed an offer.
    if (asked && this.offerRequest === asked) this.offerRequest = null;
  }

  /** The request outstanding now, to be settled by the offer being handled. */
  pendingOfferRequest(): object | null {
    return this.offerRequest;
  }

  /**
   * A trickle candidate, sent again once if the socket it went on was lost. An answer from the lock screen goes out on a socket
   * Android has already killed: the first candidates were lost with it, the
   * reconnect came two seconds later, nothing sent them again, and the call
   * never connected. A lost send (`NOT_CONNECTED`: never sent, or its answer
   * lost with the socket) waits for signaling to come back — at most the connect
   * deadline — and is sent once more while its call is still the current one. A
   * candidate that did arrive the first time is added again harmlessly.
   */
  private async sendCandidate(payload: ICECandidatePayload): Promise<void> {
    const signaling = this.manager.getSignaling();
    if (!signaling) return;
    try {
      await signaling.sendIceCandidate(payload);
    } catch (err) {
      if (!(err instanceof RpcError && err.code === "NOT_CONNECTED")) throw err;
      await this.manager.waitForSignalingConnected(CONNECT_TIMEOUT_MS);
      const call = this.manager.getCurrentCall();
      const again = this.manager.getSignaling();
      if (!again || call?.callId !== payload.callId || call.state === CallState.ENDED) return;
      logger.info("call.ice_candidate_resent", { callId: payload.callId });
      await again.sendIceCandidate(payload);
    }
  }

  // ===========================================================================
  // ICE Restart
  // ===========================================================================

  /**
   * Attempt ICE restart for P2P call
   */
  attemptIceRestart(peerId: string, reason: IceRestartReason = "drop"): void {
    const currentCall = this.manager.getCurrentCall();
    const webrtcManager = this.manager.getWebRTCManager();
    const signaling = this.manager.getSignaling();

    if (!currentCall || !webrtcManager || !signaling) {
      return;
    }

    // Don't attempt for group calls (they use SFU)
    if (currentCall.isGroupCall) {
      return;
    }

    // ONE SIDE RESTARTS, NEVER BOTH. Two restart offers collide, and the
    // polite side rolls its own back to take the other's. On iOS that rollback
    // left the phone sending no audio for the rest of the call — microphone at
    // 0, 0 kbps out, while it still heard the other side (every call where Android called and then lost its network).
    // So there is nothing to roll back: while the call is being set up the
    // callee restarts (it is the side that learns first that nothing arrived —
    // an answer published while the caller was offline), and once it has
    // connected the caller does. The other side answers the restart it is sent.
    const polite = currentCall.direction === CallDirection.INCOMING;
    const settingUp = currentCall.state === CallState.CONNECTING;
    if (polite !== settingUp) {
      logger.info("call.ice_restart_left_to_peer", {
        callId: currentCall.callId,
        state: currentCall.state,
        reason,
      });
      // Still bounded: a restart that never comes ends the call. Only for a
      // drop — a quality restart happens in a call that is still connected.
      if (!settingUp && reason === "drop") this.manager.startReconnectTimeout();
      return;
    }

    // Clear any existing ICE restart timeout
    this.manager.clearIceRestartTimeout();

    // Small delay before attempting ICE restart
    const timeout = setTimeout(async () => {
      this.manager.setIceRestartTimeout(null);
      const call = this.manager.getCurrentCall();
      const rtcManager = this.manager.getWebRTCManager();
      const sig = this.manager.getSignaling();

      if (!call || !rtcManager || !sig) {
        return;
      }

      console.log(`[P2PCallHandler] Attempting ICE restart for ${peerId}`);

      try {
        const offer = await rtcManager.attemptIceRestart(peerId, reason);

        if (offer) {
          // Start reconnect timeout as fallback. Armed before the send: the
          // send can wait for signaling to come back, and this bounds that too.
          this.manager.startReconnectTimeout();
          await this.sendRestartOffer(call, peerId, offer);
        } else {
          // Max attempts reached, try full reconnect or end call
          console.warn(
            `[P2PCallHandler] ICE restart not possible for ${peerId}, connection may fail`,
          );
          this.manager.startReconnectTimeout();
        }
      } catch (error) {
        console.error(`[P2PCallHandler] ICE restart failed:`, error);
        this.manager.startReconnectTimeout();
      }
    }, ICE_RESTART_DELAY_MS);

    this.manager.setIceRestartTimeout(timeout);
  }

  /**
   * Send an ICE restart offer, and send it again if the socket it went out on
   * was lost.
   *
   * A restart is needed exactly when the network changed, and the same change
   * kills the signaling socket. The offer sent into it was rejected when the
   * socket was replaced, and nothing sent it again: the peer never saw it, the
   * restart could not complete, and the call sat in "reconnecting" until the
   * timeout ended it — on a network that had come back seconds in.
   *
   * Sent again only while it is still the restart outstanding — the same call,
   * this device still waiting for an answer to an offer with the same ICE
   * credentials — and only for a transport failure; the reconnect timeout
   * bounds the whole of it. "The same offer" is decided by its ufrag, not its
   * text: react-native-webrtc rewrites localDescription with every candidate
   * gathered after it, so the text changes while the restart does not. What is
   * sent again is that current description, candidates gathered late included.
   */
  private async sendRestartOffer(
    call: Call,
    peerId: string,
    offer: RTCSessionDescriptionInit,
  ): Promise<void> {
    const ufrag = iceUfrag(offer.sdp);
    const outstanding = (): RTCSessionDescriptionInit | null => {
      const pc = this.manager.getWebRTCManager()?.getPeerConnection(peerId);
      const local = pc?.localDescription;
      const same =
        this.manager.isLive(call) &&
        pc?.signalingState === "have-local-offer" &&
        local?.type === "offer" &&
        ufrag !== null &&
        iceUfrag(local.sdp) === ufrag;
      return same ? { type: "offer", sdp: local!.sdp } : null;
    };
    // Sent until it is answered, not only until a send succeeds. Signaling is
    // not stored: an offer published while the peer's own socket is down is
    // simply not delivered, and the send still succeeds. Seen on
    // phones: both ends restarted, the caller's offer went out while the
    // callee was offline; the callee's offer, sent on its return, was the one
    // perfect negotiation tells the caller to ignore — the caller waited for an
    // answer to an offer nobody had, and the call died at its reconnect timeout.
    // Sent again every few seconds while still outstanding, the offer reaches
    // the peer once it is back, the polite side yields to it, and the restart
    // completes. An answer (or a newer offer) ends it: `outstanding` is null.
    let sending: RTCSessionDescriptionInit = offer;
    let sends = 0;
    for (let attempt = 1; attempt <= RESTART_OFFER_MAX_ATTEMPTS; attempt++) {
      const sig = this.manager.getSignaling();
      if (!sig) throw new Error("Signaling not initialized");
      try {
        await sig.sendOffer(call.callId, call.conversationId, serializeSdpForWire(sending));
        sends++;
        logger.info("call.ice_restart_offer_sent", { callId: call.callId, sends });
        await new Promise(r => setTimeout(r, RESTART_OFFER_RETRANSMIT_MS));
      } catch (err) {
        const transport = err instanceof RpcError && err.retryable === true;
        if (!transport) throw err;
        await this.manager.waitForSignalingConnected(RESTART_OFFER_RESEND_WAIT_MS);
      }
      const current = outstanding();
      if (!current) {
        logger.info("call.ice_restart_offer_settled", { callId: call.callId, sends });
        return;
      }
      sending = current;
    }
    logger.warn("call.ice_restart_offer_unanswered", { callId: call.callId, sends });
  }
}

/** The ICE username fragment of an SDP: what an ICE restart changes. */
function iceUfrag(sdp: string | undefined): string | null {
  return sdp?.match(/^a=ice-ufrag:(\S+)/m)?.[1] ?? null;
}
