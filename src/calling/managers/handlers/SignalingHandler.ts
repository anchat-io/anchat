/**
 * Signaling Handler
 * Handles all PubSub signaling events for calls
 */

import { tryGetLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { recordCallDeclined } from "@/core/use-cases/calls";
import { noteDirectDeclineSent } from "../declineDelivery";
import { serializeSdpForWire } from "../utils/sdpUtils";
import { logger } from "@/infrastructure/logger";
import { callTag } from "@/infrastructure/logger/callTag";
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
  CallRejectPayload,
  CallEndPayload,
  ICECandidatePayload,
  ParticipantChangePayload,
  ReactionPayload,
  SPACE_REACTIONS,
  callKind,
} from "../../types/CallTypes";

import type { CallManager } from "../CallManager";
import { sendBestEffort, type CallSignaling } from "../CallSignaling";
import type { RingVia } from "../callTiming";

/**
 * Signaling Handler - manages all PubSub call signaling events
 */
export class SignalingHandler {
  private manager: CallManager;
  /** When each sender's last reaction was shown — the receiving-side throttle. */
  private readonly lastReactionAt = new Map<string, number>();

  constructor(manager: CallManager) {
    this.manager = manager;
  }

  /**
   * Setup all signaling event handlers
   */
  setupSignalingHandlers(signaling: CallSignaling): void {
    // Incoming call invite (1:1 calls only - these ring)
    signaling.on("invite", (payload: CallInvitePayload) => {
      void this.handleIncomingCall(payload);
    });

    // Remote accepted
    signaling.on("accept", (payload: CallAcceptPayload) => {
      this.handleCallAccepted(payload);
    });

    // Remote rejected
    signaling.on("reject", (payload: CallRejectPayload) => {
      this.handleCallRejected(payload);
    });

    // Remote busy
    signaling.on("busy", (data: any) => {
      const currentCall = this.manager.getCurrentCall();
      if (currentCall?.callId === data.callId) {
        this.manager.endCallInternal(CallEndReason.BUSY);
      }
    });

    // Call cancelled
    signaling.on("cancel", (data: any) => {
      // Record UNCONDITIONALLY (Bug A): a cancel that arrives before the invite
      // (signaling reorder) must still suppress the not-yet-seated ring.
      this.manager.markCallIdCancelled(data.callId);
      // The word that another device answered counts even with no call seated here: the
      // caller's ring end may have stopped this ring a moment before it came
      // (CallManager.ringEndedFromPush).
      if (data.answeredElsewhere === true) this.manager.noteTakenElsewhere(data.callId);
      const currentCall = this.manager.getCurrentCall();
      if (currentCall?.callId === data.callId) {
        // Another device of this account took the call: not a
        // missed call, and the OS call UI says so.
        if (data.answeredElsewhere === true) {
          this.manager.endCallInternal(CallEndReason.ANSWERED_ELSEWHERE);
          return;
        }
        // The caller's cancel is also its ring end after another device of this
        // account declined: it waits for the account's word, as the
        // same end's push does.
        void this.manager.ringEndedByCaller(data.callId);
      }
    });

    // Call timeout
    signaling.on("timeout", (data: any) => {
      this.manager.markCallIdCancelled(data.callId);
      const currentCall = this.manager.getCurrentCall();
      if (currentCall?.callId === data.callId) {
        this.manager.endCallInternal(CallEndReason.NO_ANSWER);
      }
    });

    // Call ended — PRIMARY ghost-ring site: the caller's hangup sends `end`
    // (not `cancel`), so a hangup-before-invite reorder lands here.
    signaling.on("end", (payload: CallEndPayload) => {
      console.log(`[SignalingHandler] Received call.end event: callId=${callTag(payload.callId)}`);
      this.manager.markCallIdCancelled(payload.callId);
      const currentCall = this.manager.getCurrentCall();
      if (currentCall?.callId === payload.callId) {
        this.manager.endCallInternal(CallEndReason.REMOTE_HANGUP);
      }
    });

    // ICE candidate
    signaling.on("ice_candidate", (payload: ICECandidatePayload) => {
      this.handleIceCandidate(payload);
    });

    // SDP offer (for renegotiation)
    signaling.on("offer", async (data: any) => {
      await this.handleOffer(data);
    });

    // The callee asks the caller to offer (a 1:1 renegotiation)
    signaling.on("renegotiate", async data => {
      await this.handleRenegotiateRequest(data);
    });

    // SDP answer
    signaling.on("answer", async (data: any) => {
      await this.handleAnswer(data);
    });

    // Media state changes
    signaling.on("mute", (payload: any) => {
      this.handleMediaStateChange(payload);
    });

    signaling.on("video_toggle", (payload: any) => {
      this.handleMediaStateChange(payload);
    });

    // A reaction in the Space this device is in — only one of the known ones,
    // and at most one per sender every 400 ms: the sender's own throttle is
    // its app's, and a modified client could otherwise fill everyone's screen.
    signaling.on("reaction", (payload: ReactionPayload) => {
      const call = this.manager.getCurrentCall();
      if (!call?.isGroupCall || call.callId !== payload.callId) return;
      if (!(SPACE_REACTIONS as readonly string[]).includes(payload.emoji)) return;
      const now = Date.now();
      if (now - (this.lastReactionAt.get(payload.userId) ?? 0) < 400) return;
      this.lastReactionAt.set(payload.userId, now);
      if (this.lastReactionAt.size > 200) this.lastReactionAt.clear();
      this.manager.emit("call:reaction", payload);
    });

    // Group call participant events
    signaling.on("participant_join", (payload: ParticipantChangePayload) => {
      void this.handleParticipantJoin(payload);
    });

    signaling.on("participant_leave", (payload: ParticipantChangePayload) => {
      this.handleParticipantLeave(payload);
    });

    // Video consent request from host
    signaling.on("video_consent_request", (payload: any) => {
      this.handleVideoConsentRequest(payload);
    });

    // Video consent response from participant
    signaling.on("video_consent_response", (payload: any) => {
      this.handleVideoConsentResponse(payload);
    });
  }

  // ===========================================================================
  // Call Lifecycle Handlers
  // ===========================================================================

  /**
   * Handle incoming call (WS-signaling path).
   *
   * Call construction + participant resolution lives in the shared
   * `CallManager.processIncomingInvite` — this handler adds the
   * signaling-specific bits (peer encryption setup, ring ack to caller). There
   * is no call topic to subscribe to: the call's frames arrive on this
   * account's call-signal inbox, held for the life of CallSignaling.
   */
  private async handleIncomingCall(payload: CallInvitePayload): Promise<void> {
    // Read BEFORE the invite is processed: processing it may itself send the
    // answer (a deferred one), and that one is not a resend.
    const held = this.manager.getCurrentCall() as (Call & { _acceptSent?: unknown }) | null;
    const answeredBefore =
      held?.callId === payload.callId &&
      held.callerId === payload.callerId &&
      held._acceptSent !== undefined;
    // A ring opened from its deposit (pulled), or relayed on the socket: never a push here.
    const via = (payload as CallInvitePayload & { ringVia?: RingVia }).ringVia ?? "pull";
    const result = await this.manager.processIncomingInvite(payload, via);
    if (answeredBefore && result.call) {
      // The caller is still inviting: our answer never reached it.
      sendBestEffort("answer-resend", this.manager.resendAnswer(payload.callId));
    }
    if (result.declined) {
      this.answerDeclinedInvite(payload);
      return;
    }
    if (result.busy) {
      const signaling = this.manager.getSignaling();
      sendBestEffort(
        "busy",
        signaling?.sendBusy(payload.callId, payload.conversationId, payload.callerId),
      );
      return;
    }
    // Dropped by a ghost-ring guard (cancelled/stale) — no call was seated.
    // Do NOT subscribe or sendRing; the native CallKit UI (if any) was already
    // dismissed inside processIncomingInvite.
    if (result.dropped || !result.call) {
      return;
    }

    // Signaling setup (the peer) must run EXACTLY ONCE
    // per call, regardless of how many invites for this callId arrive. Two
    // paths converge here: a VoIP-push-seated call whose offer-carrying WS
    // invite reconciles here (first time setup runs), and a duplicate/retried
    // WS invite for an already-set-up call (must be a no-op). Without this
    // guard the latter re-subscribes and re-sends RING → the caller gets a
    // spurious second ringback. Tracked on the call object (same convention as
    // _pendingOffer / _answerPending) so it is garbage-collected with the call.
    const call = result.call as Call & { _wsSignalingSetup?: boolean };
    if (call._wsSignalingSetup) {
      return;
    }

    const signaling = this.manager.getSignaling();
    if (!signaling) return;

    call._wsSignalingSetup = true;
    // Always 1:1: an invite is refused unless it says so (a Space is started
    // on the server and learned from `space.started`, never from an invite).
    // No ringing ack goes back: the ring is a stored deposit, and the caller learns
    // nothing of the callee's phone until it answers or declines.
    signaling.setPeer(payload.callId, payload.callerId);
    console.log("[SignalingHandler] Incoming call from:", payload.callerId);
  }

  /**
   * An invite for a call this device has declined — a retransmit, or
   * the ring deposit opened only after the user said no on the push. Answered
   * with the decline (a stored `call.reject` through the caller's door) on the
   * session the ring made.
   */
  private answerDeclinedInvite(payload: CallInvitePayload): void {
    const signaling = this.manager.getSignaling();
    if (!signaling?.hasSession(payload.callId)) {
      logger.info("call.declined_invite_not_answered", {
        callId: payload.callId,
        reason: "no_session",
      });
      return;
    }
    logger.info("call.declined_invite_answered", { callId: payload.callId });
    // This device's own DECLINED row: the ring it was tapped on is opened only now.
    void this.recordDeclinedRing(payload);
    sendBestEffort(
      "reject",
      signaling
        .sendReject({
          callId: payload.callId,
          conversationId: payload.conversationId,
          rejecterId: this.manager.getUserId(),
          reason: CallEndReason.DECLINED,
          timestamp: Date.now(),
        })
        // A decline tapped on the push waits for this under background time.
        .then(() => noteDirectDeclineSent(payload.callId)),
    );
  }

  private async recordDeclinedRing(payload: CallInvitePayload): Promise<void> {
    const infra = tryGetLocalFirstInfra();
    if (!infra) return;
    try {
      await recordCallDeclined(
        {
          callId: payload.callId,
          declinedAt: new Date().toISOString(),
          call: {
            conversationId: payload.conversationId,
            callerUserId: payload.callerId,
            selfUserId: this.manager.getUserId(),
            callType: payload.callType === CallType.VIDEO ? "VIDEO" : "AUDIO",
            rangAt: new Date(payload.timestamp).toISOString(),
          },
        },
        {
          db: infra.db,
          callHistoryRepo: infra.callHistoryRepo,
          conversationRepo: infra.conversationRepo,
        },
      );
    } catch (err) {
      logger.warn("call.history_decline_failed", {
        error: err instanceof Error ? err.name : "unknown",
      });
    }
  }

  /**
   * Handle call accepted (for outgoing calls)
   */
  private async handleCallAccepted(payload: CallAcceptPayload): Promise<void> {
    const currentCall = this.manager.getCurrentCall();
    if (!currentCall || currentCall.callId !== payload.callId) {
      return;
    }

    // Guard against duplicate accept messages
    if (currentCall.state === CallState.CONNECTED || currentCall.state === CallState.CONNECTING) {
      console.log("[SignalingHandler] Ignoring duplicate accept");
      return;
    }

    this.manager.clearRingTimeout();
    this.manager.updateCallState(CallState.CONNECTING);

    try {
      const webrtcManager = this.manager.getWebRTCManager();
      if (!webrtcManager) {
        throw new Error("WebRTC manager not available");
      }

      await webrtcManager.setRemoteDescription(payload.accepterId, JSON.parse(payload.sdpAnswer));

      // Process any queued ICE candidates
      await this.manager.processQueuedIceCandidates(payload.accepterId);

      console.log("[SignalingHandler] Call accepted by:", payload.accepterId);
    } catch (error) {
      console.error("[SignalingHandler] Failed to handle accept:", error);
      this.manager.endCallInternal(CallEndReason.ERROR);
    }
  }

  /**
   * Handle call rejected
   */
  private handleCallRejected(payload: CallRejectPayload): void {
    const currentCall = this.manager.getCurrentCall();
    if (!currentCall || currentCall.callId !== payload.callId) {
      return;
    }
    // A reject is an answer to the ring. Once one of the callee's devices has
    // accepted, a reject from another of them is not the call's.
    if (currentCall.state !== CallState.CALLING) {
      logger.info("call.reject_after_accept_ignored", { callId: payload.callId });
      return;
    }

    this.manager.endCallInternal(payload.reason || CallEndReason.REJECTED);
  }

  // ===========================================================================
  // ICE & SDP Handlers
  // ===========================================================================

  /**
   * Handle ICE candidate from remote
   */
  private async handleIceCandidate(payload: ICECandidatePayload): Promise<void> {
    const currentCall = this.manager.getCurrentCall();
    if (!currentCall) {
      console.log("[SignalingHandler] Ignoring ICE candidate: no current call");
      return;
    }

    const webrtcManager = this.manager.getWebRTCManager();
    const peerConnection = webrtcManager?.getPeerConnection(payload.senderId);

    if (!webrtcManager || !peerConnection) {
      console.log(`[SignalingHandler] Queuing ICE candidate from ${payload.senderId}`);
      this.manager.queueIceCandidate(payload.senderId, payload);
      return;
    }

    if (!peerConnection.remoteDescription) {
      console.log(`[SignalingHandler] Queuing ICE candidate (no remote description)`);
      this.manager.queueIceCandidate(payload.senderId, payload);
      return;
    }

    try {
      const candidate = JSON.parse(payload.candidate);
      await webrtcManager.addIceCandidate(payload.senderId, candidate);
    } catch (error) {
      console.error("[SignalingHandler] Failed to add ICE candidate:", error);
    }
  }

  /**
   * Handle a renegotiation SDP offer (mid-call: video upgrade, ICE restart).
   * Glare-safe via WebRTCManager.handleRemoteOffer (perfect negotiation):
   * a colliding offer is either ignored (we are impolite — the remote will
   * roll back and take ours) or accepted after rolling back our own (polite).
   */
  private async handleOffer(data: any): Promise<void> {
    const currentCall = this.manager.getCurrentCall();
    const webrtcManager = this.manager.getWebRTCManager();
    const signaling = this.manager.getSignaling();

    if (!currentCall || !webrtcManager || !signaling) return;

    // Noted BEFORE the offer is applied: applying it can make the connection
    // ask again at once (a need the offer did not cover), and that newer
    // request must survive this offer's settling.
    const asked = this.manager.pendingOfferRequest();
    try {
      const answer = await webrtcManager.handleRemoteOffer(data.senderId, JSON.parse(data.sdp));
      if (!answer) return; // glare: ignored as the impolite peer
      this.manager.offerArrived(asked);
      await this.manager.processQueuedIceCandidates(data.senderId);
      await signaling.sendAnswer(
        currentCall.callId,
        currentCall.conversationId,
        serializeSdpForWire(answer),
      );
    } catch (error) {
      console.error("[SignalingHandler] Failed to handle offer:", error);
    }
  }

  /**
   * The callee asks for an offer (P2PCallHandler.requestOffer): make the next
   * offer let it send what it now sends, and make it. Only the caller of a 1:1
   * call answers this. With an offer of its own already out, the request is
   * left: that offer settles first, and the callee asks again.
   */
  private async handleRenegotiateRequest(data: {
    callId: string;
    senderId: string;
    kinds: unknown;
  }): Promise<void> {
    const call = this.manager.getCurrentCall();
    const webrtcManager = this.manager.getWebRTCManager();
    const signaling = this.manager.getSignaling();
    if (!call || !webrtcManager || !signaling) return;
    if (call.callId !== data.callId || call.isGroupCall) return;
    const peerId = call.calleeId;
    if (call.direction !== CallDirection.OUTGOING || !peerId || data.senderId !== peerId) return;
    const kinds = (Array.isArray(data.kinds) ? data.kinds : []).filter(
      (k: unknown): k is "audio" | "video" => k === "audio" || k === "video",
    );
    // A remote description here is the callee's answer, which came in its
    // accept — so the call is bound to the device that answered, and a request
    // from any other device of the callee was already dropped (CallSignaling).
    const pc = webrtcManager.getPeerConnection(peerId);
    if (!pc || !pc.remoteDescription || pc.signalingState !== "stable") return;
    try {
      // ONE offer. Opening a transceiver to receive makes the connection fire
      // `negotiationneeded`, and the caller's own handler offers on it; making
      // a second one here raced it — two offers on one connection, the second
      // refused ("order of m-lines … doesn't match").
      // Only when nothing changed is there no such event, and the offer is
      // made here.
      if (webrtcManager.ensureReceiving(peerId, kinds)) {
        logger.info("call.offer_on_request", { callId: call.callId, kinds, by: "negotiation" });
        return;
      }
      const offer = await webrtcManager.renegotiate(peerId);
      if (!offer) return;
      await signaling.sendOffer(call.callId, call.conversationId, serializeSdpForWire(offer));
      logger.info("call.offer_on_request", { callId: call.callId, kinds, by: "request" });
    } catch (error) {
      logger.warn("call.offer_on_request_failed", {
        callId: call.callId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Handle a renegotiation SDP answer. Stale answers (for an offer we rolled
   * back during glare) are dropped by WebRTCManager.handleRemoteAnswer.
   */
  private async handleAnswer(data: any): Promise<void> {
    const currentCall = this.manager.getCurrentCall();
    const webrtcManager = this.manager.getWebRTCManager();

    if (!currentCall || !webrtcManager) return;

    try {
      const applied = await webrtcManager.handleRemoteAnswer(data.senderId, JSON.parse(data.sdp));
      if (applied) {
        await this.manager.processQueuedIceCandidates(data.senderId);
      }
    } catch (error) {
      console.error("[SignalingHandler] Failed to handle answer:", error);
    }
  }

  // ===========================================================================
  // Media & Participant Handlers
  // ===========================================================================

  /**
   * Handle media state change from remote
   */
  private handleMediaStateChange(payload: any): void {
    const currentCall = this.manager.getCurrentCall();
    if (!currentCall) return;

    let participant = currentCall.participants.get(payload.userId);

    // Create participant if not exists
    if (!participant) {
      // Honest default: a peer's video is OFF until proven on (a live remote
      // video track via track:added, or an explicit media_state isVideoEnabled).
      // The old optimistic `true` made a camera-deferred peer (background answer)
      // render as "on" with a black frame, and re-broadcasts clobbered the
      // truthful track-driven state with the stale assumption.
      participant = {
        userId: payload.userId,
        role: CallParticipantRole.PARTICIPANT,
        connectionState: ParticipantConnectionState.CONNECTED,
        isAudioMuted: false,
        isVideoEnabled: false,
        isScreenSharing: false,
        isSpeaking: false,
        audioLevel: 0,
        joinedAt: Date.now(),
      };
      currentCall.participants.set(payload.userId, participant);
    }

    // Update state
    if (payload.isAudioMuted !== undefined) {
      participant.isAudioMuted = payload.isAudioMuted;
    }
    if (payload.isVideoEnabled !== undefined) {
      participant.isVideoEnabled = payload.isVideoEnabled;
    }

    // Check if from host
    const isFromHost = currentCall.isGroupCall && payload.userId === currentCall.callerId;
    if (isFromHost) {
      this.manager.emit("call:host_media_changed", {
        hostId: payload.userId,
        isVideoEnabled: payload.isVideoEnabled,
        isAudioMuted: payload.isAudioMuted,
      });
    }

    this.manager.emit("call:participant_joined", { call: currentCall, participant });
  }

  /**
   * Handle participant join. Resolves avatar encryption settings ONCE here
   * so every UI consumer reads the populated participant directly — no N+1
   * lookups in render paths (this was the source of the old GlobalCallOverlay
   * avatar fetch fan-out per participant).
   */
  private async handleParticipantJoin(payload: ParticipantChangePayload): Promise<void> {
    const currentCall = this.manager.getCurrentCall();
    if (!currentCall || currentCall.callId !== payload.callId) return;
    if (payload.userId === this.manager.getUserId()) return;

    const existingParticipant = currentCall.participants.get(payload.userId);

    // Only resolve from local DB if we don't already have the encryption
    // metadata cached on the existing participant. Wire payload (typically
    // from SFU welcome) carries displayName + plain avatarUrl, NOT the
    // encryption key needed for encrypted IPFS avatars.
    const needsProfileResolve =
      !existingParticipant?.avatarEncryptionKey && !existingParticipant?.displayName;
    const profile = needsProfileResolve
      ? await this.manager.resolveUserProfile(payload.userId)
      : {};

    const participant: CallParticipant = {
      userId: payload.userId,
      displayName: payload.displayName || existingParticipant?.displayName || profile.displayName,
      avatarUrl: payload.avatarUrl || existingParticipant?.avatarUrl || profile.avatarUrl,
      avatarEncryptionKey: existingParticipant?.avatarEncryptionKey || profile.avatarEncryptionKey,
      isUserAvatar: existingParticipant?.isUserAvatar ?? profile.isUserAvatar,
      role: existingParticipant?.role || CallParticipantRole.PARTICIPANT,
      connectionState: existingParticipant?.connectionState || ParticipantConnectionState.CONNECTED,
      isAudioMuted: payload.isAudioMuted ?? existingParticipant?.isAudioMuted ?? true,
      isVideoEnabled: payload.isVideoEnabled ?? existingParticipant?.isVideoEnabled ?? false,
      isScreenSharing: existingParticipant?.isScreenSharing ?? false,
      isSpeaking: existingParticipant?.isSpeaking ?? false,
      audioLevel: existingParticipant?.audioLevel ?? 0,
      joinedAt: existingParticipant?.joinedAt || Date.now(),
    };

    currentCall.participants.set(payload.userId, participant);
    this.manager.emit("call:participant_joined", { call: currentCall, participant });
  }

  /**
   * A peer's own "I left". In a Space it removes nobody: who is shown there is the
   * SFU's word (`participant-left`) and the server's seat feed, never a peer's frame —
   * a member that said it left while the SFU still forwarded to it vanished from every
   * screen and kept listening.
   * MUTATION: deleted as before — a seated member hides from everyone by its own frame.
   */
  private handleParticipantLeave(payload: ParticipantChangePayload): void {
    const currentCall = this.manager.getCurrentCall();
    if (!currentCall || currentCall.callId !== payload.callId) return;
    if (payload.userId === this.manager.getUserId()) return;
    if (callKind(currentCall) === "space") {
      logger.info("call.space.peer_leave_ignored", {});
      return;
    }

    currentCall.participants.delete(payload.userId);
    this.manager.emit("call:participant_left", { call: currentCall, userId: payload.userId });
  }

  // ===========================================================================
  // Permission Handlers
  // ===========================================================================

  /**
   * Handle video consent request from host
   */
  private handleVideoConsentRequest(payload: any): void {
    const currentCall = this.manager.getCurrentCall();
    if (!currentCall || currentCall.callId !== payload.callId) return;
    if (payload.targetUserId !== this.manager.getUserId()) return;

    console.log("[SignalingHandler] Received video consent request from host");
    this.manager.emit("call:video_consent_request", payload);
  }

  /**
   * Handle video consent response from participant
   */
  private handleVideoConsentResponse(payload: any): void {
    const currentCall = this.manager.getCurrentCall();
    if (!currentCall || currentCall.callId !== payload.callId) return;
    if (currentCall.callerId !== this.manager.getUserId()) return;

    console.log(
      `[SignalingHandler] Video consent response from ${payload.userId}: ${payload.answer}`,
    );

    // An acceptance needs nothing from the host: the participant turns their
    // own camera on (respondToVideoConsent), and its arrival shows it.
    this.manager.emit("call:video_consent_response", payload);
  }
}
