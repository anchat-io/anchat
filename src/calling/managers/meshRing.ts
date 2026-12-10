/**
 * An added person's side of a group call before it joins (anonymous seats): the ring — from its sealed deposit
 * (`group.seat`, the seat and its secret, the roster), or from the push when the
 * app was not running — and the media its answer opens.
 *
 * Seated like a 1:1 ring (RINGING, the ring timeout, the call screen's
 * incoming surface), but never as a 1:1 invite: no session and no offer exist
 * yet. The added person offers to everyone once it has joined.
 */

import { AppState } from "react-native";
import { logger } from "@/infrastructure/logger";
import { logRingSeen, type RingVia } from "./callTiming";
import { TurnUnavailableError, type TurnService } from "@/infrastructure/turn";
import { meshSendBudget } from "@/calling/media/videoSenderPolicy";
import { meshParticipant, type LocalProfile } from "@/calling/mesh/meshParticipants";
import { getCallKeepService } from "../native/CallKeepService";
import { WebRTCManager, ensureMediaPermissions } from "./WebRTCManager";
import {
  CallDirection,
  CallState,
  CallType,
  type Call,
  type CallInvitePayload,
} from "../types/CallTypes";

/** What a ring needs of CallManager. */
export interface RingSeat {
  getUserId(): string;
  getCurrentCall(): Call | null;
  setCurrentCall(call: Call | null): void;
  updateCallState(state: CallState): void;
  emit(event: string, ...args: unknown[]): boolean;
  isInCall(): boolean;
  isLive(call: Call): boolean;
  startRingTimeout(): void;
  resolveUserProfile(userId: string): Promise<LocalProfile>;
  getTurnService(): TurnService;
  setWebRTCManager(manager: WebRTCManager | null): void;
}

/** A person the ring shows: rung, or in the call. */
export interface RingPerson {
  userId: string;
  phase: "ringing" | "joined";
}

/** What a ring is seated from: the push's ids, or the opened ring. */
export interface RingFacts {
  callId: string;
  addedBy: string;
  ringConversationId: string;
  /** The ring's seat id: which ring of the call this is (its CallKit UUID). */
  ringId: string;
  media: "AUDIO" | "VIDEO";
  /** How the ring came, and when it started (`call.ring_seen`). */
  via: RingVia;
  startedAtMs: number | null;
}

export class MeshRing {
  constructor(private readonly host: RingSeat) {}

  /** The push's ring: the parties come with the state (`fill`), or the join. */
  async fromPush(payload: CallInvitePayload): Promise<{ busy: boolean; call?: Call }> {
    // The push parsers read it from the opened ring seal's `ring_id` (the seat) and refuse a
    // mesh ring without it.
    if (!payload.ringId) throw new Error("[MeshRing] a mesh ring push names no invitation");
    const call = await this.seat({
      callId: payload.callId,
      addedBy: payload.callerId,
      ringConversationId: payload.conversationId,
      ringId: payload.ringId,
      media: payload.callType === CallType.VIDEO ? "VIDEO" : "AUDIO",
      via: "push",
      startedAtMs: payload.timestamp,
    });
    return call ? { busy: false, call } : { busy: true };
  }

  /** The opened ring's: seated (or the push's seat updated), its people as tiles. */
  async fromRing(facts: RingFacts, people: readonly RingPerson[]): Promise<Call | null> {
    const call = await this.seat(facts);
    if (call) await this.fill(call, people);
    return call;
  }

  /**
   * The ring's people as tiles, from this phone's own `users` rows: the adder,
   * the parties in the call, the others rung. A party already shown is kept.
   */
  async fill(call: Call, people: readonly RingPerson[]): Promise<void> {
    const self = this.host.getUserId();
    for (const p of people) {
      if (p.userId === self || call.participants.has(p.userId)) continue;
      const profile = await this.host.resolveUserProfile(p.userId);
      const status = p.phase === "ringing" ? "ringing" : "connecting";
      call.participants.set(p.userId, meshParticipant(p.userId, profile, status, Date.now()));
    }
    // The screen re-reads the call's people from the state it is told of.
    if (this.host.getCurrentCall() === call) this.host.updateCallState(call.state);
  }

  /**
   * Seat the ring, or the same call already seated (the push came first).
   * Busy in another call: it rings out on the server (one call per phone).
   */
  private async seat(facts: RingFacts): Promise<Call | null> {
    const current = this.host.getCurrentCall();
    if (current?.callId === facts.callId && current.mesh) {
      // Still ringing under an earlier seat whose end never reached this phone:
      // the ring it shows now is the newer one, and its decline names it.
      if (current.state === CallState.RINGING && current.mesh.ringId !== facts.ringId) {
        logger.info("call.mesh.ring_renewed", { callId: facts.callId });
        current.mesh.ringId = facts.ringId;
      }
      return current;
    }
    if (this.host.isInCall()) {
      logger.info("call.mesh.ring_while_busy", { callId: facts.callId });
      return null;
    }
    const call = this.ringingCall(facts);
    const adder = await this.host.resolveUserProfile(facts.addedBy);
    call.participants.set(
      facts.addedBy,
      meshParticipant(facts.addedBy, adder, "connecting", Date.now()),
    );
    if (this.host.isInCall()) return null;
    this.host.setCurrentCall(call);
    this.host.updateCallState(CallState.RINGING);
    logRingSeen(facts.via, facts.startedAtMs, "mesh");
    this.host.startRingTimeout();
    return call;
  }

  private ringingCall(facts: RingFacts): Call {
    const video = facts.media === "VIDEO";
    return {
      callId: facts.callId,
      conversationId: facts.ringConversationId,
      callType: video ? CallType.VIDEO : CallType.AUDIO,
      direction: CallDirection.INCOMING,
      state: CallState.IDLE,
      callerId: facts.addedBy,
      calleeId: this.host.getUserId(),
      isGroupCall: false,
      mesh: {
        originCallId: null,
        ringConversationId: facts.ringConversationId,
        ringId: facts.ringId,
      },
      participants: new Map(),
      startedAt: Date.now(),
      duration: 0,
      isLocalAudioMuted: false,
      isLocalVideoEnabled: video,
      isSpeakerEnabled: video,
      networkQuality: 5,
    };
  }

  /**
   * The WebRTC manager and the capture of a mesh call this phone answers:
   * relay-only TURN first (a failure aborts, never STUN), the permissions, then
   * the mesh capture (360p, set as the budget BEFORE the camera opens). A video
   * call answered in the background starts audio-only and defers the camera,
   * as a 1:1 call does.
   */
  async initializeMedia(call: Call): Promise<void> {
    const turn = this.host.getTurnService();
    // The group call's own credential: one for all of its pairs, never another call's.
    const fresh = await turn.ensureFresh(call.callId);
    if (!fresh.ok) throw new TurnUnavailableError(fresh.reason, fresh.cause);
    await ensureMediaPermissions(call.callType);
    if (!this.host.isLive(call)) return;
    const webrtc = new WebRTCManager(await turn.getWebRTCConfig(call.callId), call.callId);
    const video = call.callType === CallType.VIDEO;
    const deferVideo = video && AppState.currentState !== "active";
    if (deferVideo) webrtc.markVideoDeferred();
    await webrtc.applySendBudget(meshSendBudget(1));
    this.host.setWebRTCManager(webrtc);
    getCallKeepService().startCallMediaService({ isVideo: video && !deferVideo });
    const stream = await webrtc.initializeLocalMedia({
      audio: true,
      video: video && !deferVideo ? webrtc.captureConstraints() : false,
    });
    webrtc.startQualityMonitoring();
    this.host.emit("call:local_stream", stream);
  }
}
