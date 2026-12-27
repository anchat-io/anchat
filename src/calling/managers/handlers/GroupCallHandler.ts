/**
 * Group Call Handler — a Space on the SFU.
 *
 * The server is the authority on the Space: `space.start` decides whether it
 * may start (role, tier, one per group), `space.join` whether there is a seat.
 * Only once the server has said yes does this device open media and join the
 * SFU room, whose id is the Space id — the seat is what admits the person to
 * it (`webrtc_admit`), and the SFU holds every removal, mute and the stage
 * against a modified client too. While in the room it says so every 30 s
 * (`space.heartbeat`) and leaving frees its seat (`space.leave`). A room lost
 * is joined again through the seat (readmit): the server says yes, or why not.
 * The Space's start, end, host and seats reach every member as `space.*`
 * events; nothing about them is announced peer to peer.
 */

import { generateUUID } from "@/shared/uuid";
import { TurnUnavailableError } from "@/infrastructure/turn";
import { logger } from "@/infrastructure/logger";
import { callTag } from "@/infrastructure/logger/callTag";
import {
  heartbeatSpace,
  joinSpace,
  leaveSpace,
  startSpace,
  endAbandonedSpace,
  ownLiveSpaceOf,
  SpaceStartUnsettledError,
} from "@/core/use-cases/spaces";
import { humanizeSpaceError } from "@/shared/errorMessages";
import { isTransientRpcCode } from "@/infrastructure/sync/types";
import { ensureMicrophonePermission } from "../WebRTCManager";
import type { SFUClient } from "../SFUClient";
import { SfuReadmitRefusedError } from "../sfuErrors";
import {
  Call,
  CallState,
  CallType,
  CallDirection,
  CallEndReason,
  CallParticipant,
  CallParticipantRole,
  ParticipantConnectionState,
} from "../../types/CallTypes";

import type { CallManager } from "../CallManager";
import { getSystemCall } from "../../native/SystemCall";
import type { SystemTelling } from "../../native/SystemCall.types";
import { awaitSystemLine, beginSystemLine } from "../../systemLine";

/** How often a device in a Space says so; the server frees a seat silent for 90 s. */
const HEARTBEAT_MS = 30_000;

/** A server refusal or failure, carried to the screen with its friendly copy. */
export class SpaceCallError extends Error {
  constructor(
    readonly friendly: { message: string; code: string },
    readonly cause: unknown,
  ) {
    super(friendly.message);
    this.name = "SpaceCallError";
  }
}

/**
 * Group Call Handler - manages the Space lifecycle with the SFU
 */
export class GroupCallHandler {
  private manager: CallManager;
  /** The heartbeat of the Space this device is in, named by its call. */
  private heartbeat: { callId: string; timer: ReturnType<typeof setInterval> } | null = null;

  constructor(manager: CallManager) {
    this.manager = manager;
  }

  // ===========================================================================
  // Start a Space
  // ===========================================================================

  /**
   * Start a Space in a group (OWNER/ADMIN on a paid tier — the server checks).
   * Paints CONNECTING at once; the server calls, media and the SFU join run in
   * the background, and a refusal surfaces as `call:error` with its reason.
   */
  async initiateGroupCall(conversationId: string): Promise<Call> {
    console.log(`[GroupCallHandler] initiateGroupCall: conv=${conversationId}`);

    // Force-cleanup any stale call without triggering UI ceremony.
    // SFUClient is now an instance field of CallManager (no module-level
    // singleton to reset); leaveRoom + setSFUClient(null) is sufficient
    // disposal, and CallManager.cleanup() handles the rest on next end.
    if (this.manager.isInCall()) {
      console.warn("[GroupCallHandler] Force-cleaning stale call before new group call");
      // A Space the stale call sat in: its heartbeat stops and its seat goes,
      // or it would stay held until space-reap.
      const stale = this.manager.getCurrentCall();
      if (stale?.isGroupCall) {
        this.stopHeartbeat();
        void this.releaseSeat(stale);
      }
      const sfuClient = this.manager.getSFUClient();
      if (sfuClient) {
        try {
          sfuClient.leaveRoom();
        } catch {}
        this.manager.setSFUClient(null);
      }
      this.manager.setCurrentCall(null);
    }

    if (!this.manager.getSignaling()) {
      throw new Error("CallManager signaling not initialized. Was initialize() called?");
    }

    // The Space id: the SFU room, the call-history id, the key of every seat.
    const spaceId = generateUUID();

    // Resolve self profile (local DB, ~5ms) for the participant entry. Other
    // group participants arrive dynamically via SFU welcome → participant_join.
    const selfId = this.manager.getUserId();
    const selfProfile = await this.manager.resolveUserProfile(selfId);
    const participants = new Map<string, CallParticipant>();
    participants.set(selfId, {
      userId: selfId,
      displayName: selfProfile.displayName ?? this.manager.getDisplayName(),
      avatarUrl: selfProfile.avatarUrl ?? this.manager.getAvatarUrl(),
      avatarEncryptionKey: selfProfile.avatarEncryptionKey,
      isUserAvatar: selfProfile.isUserAvatar,
      role: CallParticipantRole.HOST,
      connectionState: ParticipantConnectionState.CONNECTED,
      isAudioMuted: false,
      isVideoEnabled: false,
      isScreenSharing: false,
      isSpeaking: false,
      audioLevel: 0,
      joinedAt: Date.now(),
    });

    const call = this.manager.createCallObject({
      callId: spaceId,
      conversationId,
      // A Space is just a Space: everyone joins with the camera off and opens
      // it themselves (the join captures the microphone only), so the call is a
      // video one and the camera starts off.
      callType: CallType.GROUP_VIDEO,
      direction: CallDirection.OUTGOING,
      callerId: selfId,
      isGroupCall: true,
      participants,
    });

    // Told to the system's call stack (Android), not waited for here: the paint is not held
    // up. The setup waits for it only when a phone call is live.
    const line = beginSystemLine(call.callId, "joining", { video: true, speaker: true });

    // Paint CONNECTING NOW — before the server, TURN and the SFU join.
    this.manager.setCurrentCall(call);
    this.manager.updateCallState(CallState.CONNECTING);

    void this.runGroupSetup(call, line);
    return call;
  }

  /**
   * Background setup for a Space this device starts. Failures surface visibly
   * via call:error (GlobalCallOverlay Alert) + tear down — never silent, never
   * half-open.
   *
   * The connect deadline is not running yet: the call is CONNECTING from the
   * tap, but the 20 s that bound media negotiation start when the SFU join
   * does (`joinGroupCall`), not while the start waits on the network. Every step before it has its own bound: the permission
   * dialog is the user's, TURN and `space.start` / `space.join` have their
   * request deadlines, and the transport's queue gives up on a socket that
   * never opens.
   *
   * A Space this device may have made is ended when the setup is abandoned —
   * the call over for any reason — once the start has answered (`started`), or
   * when it failed with its outcome open (`mayHaveStarted`): the request may
   * have landed whatever the answer said.
   */
  private async runGroupSetup(call: Call, line: SystemTelling | null): Promise<void> {
    const isStillCurrent = () => this.manager.isLive(call);
    let started = false;
    let mayHaveStarted = false;
    try {
      // Media permission gate — BEFORE any outward effect: a Space must not
      // start for a host who cannot speak in it. The microphone only: the
      // camera starts off and is asked for when the host turns it on. Unbounded user-interactive waits precede TTL-bound
      // network preflights.
      await ensureMicrophonePermission();
      if (!isStillCurrent()) return;

      // A phone call is live: the Space starts only once the system has put it on hold. Not
      // held, it throws by name before anything is asked of the server (the catch below says it
      // and ends the call here).
      if (line?.otherCallLive) {
        await awaitSystemLine(call.callId, line);
        if (!isStillCurrent()) return;
      }

      // Pre-flight TURN — relay-only: a failure aborts the call (no STUN-only). The Space's own
      // credential, the one its SFU connection uses.
      const turnCheck = await this.manager.getTurnService().ensureFresh(call.callId);
      if (!turnCheck.ok) {
        throw new TurnUnavailableError(turnCheck.reason, turnCheck.cause);
      }
      if (!isStillCurrent()) return;

      try {
        await startSpace(
          { spaceId: call.callId, conversationId: call.conversationId },
          this.manager.getSpaceDeps(),
        );
        started = true;
      } catch (err) {
        const live = ownLiveSpaceOf(err, this.manager.getUserId());
        if (live === null) {
          mayHaveStarted = err instanceof SpaceStartUnsettledError;
          throw new SpaceCallError(humanizeSpaceError(err, "SPACE-001"), err);
        }
        // The group's live Space is this account's own — the first start landed
        // and its answer was lost, or the account hosts it on another device —
        // so the host joins it, as host. The call took a fresh id for a Space
        // that was never made; it is the live one's now, before anything has
        // used it (no seat, no topic, no room). It is not `started`: this
        // device did not make it, so a setup that fails ends nothing — it may
        // be in use on the other device, and space-reap ends an empty one.
        logger.info("space.start_joined_own_live", { spaceId: live, askedCallId: call.callId });
        // The call told to the system follows the id, or no end would find it.
        getSystemCall().rekey(call.callId, live);
        call.callId = live;
      }
      if (!isStillCurrent()) {
        if (started) this.endAbandoned(call.callId);
        return;
      }

      // The host takes a seat like anyone, and the rest of the join is shared.
      await this.joinGroupCall();
      // Hung up while joining: joinGroupCall left quietly, and the Space this
      // device started would stay LIVE, empty, until space-reap found it.
      if (!isStillCurrent() && started) this.endAbandoned(call.callId);
    } catch (error) {
      // Ended during setup: the teardown already ran; see P2P runOutgoingSetup.
      if (!isStillCurrent()) {
        logger.info("call.group_setup_stopped_after_end", {
          callId: call.callId,
          error: String(error),
        });
        if (started || mayHaveStarted) this.endAbandoned(call.callId);
        return;
      }
      console.error("[GroupCallHandler] Space setup failed:", error);
      this.manager.emit("call:error", {
        call: this.manager.getCurrentCall(),
        error: error as Error,
      });
      await this.manager.endCallInternal(CallEndReason.ERROR);
      // A Space this device started and could not sit in: end it, rather than
      // leave a LIVE badge on everyone's screen until space-reap finds it empty.
      if (started || mayHaveStarted) this.endAbandoned(call.callId);
    }
  }

  /**
   * End a Space this device started, or may have, but left before anyone could
   * use it. One that was never made (NOT_FOUND) is said so and needs nothing
   * more. The end waits for the socket like any request, for the transport's
   * queue bound; when it does not get out, space-reap ends a Space that stays
   * empty for 2 minutes (it runs every minute).
   */
  private endAbandoned(spaceId: string): void {
    endAbandonedSpace({ spaceId }, this.manager.getSpaceDeps()).then(
      ended =>
        logger.info(ended ? "space.end_abandoned" : "space.end_abandoned_none_made", { spaceId }),
      (err: unknown) => logger.warn("space.end_abandoned_failed", { spaceId, error: String(err) }),
    );
  }

  // ===========================================================================
  // Join a Space
  // ===========================================================================

  /**
   * Join a live Space. `hostId` is its host as the local `spaces` row names it
   * — the server's word, not whoever announced first.
   */
  async joinGroupCallById(spaceId: string, conversationId: string, hostId: string): Promise<void> {
    // Resolve full host profile (avatar + encryption key) so UI consumers
    // get correctly-rendered avatars without N+1 lookups.
    const selfId = this.manager.getUserId();
    const [hostProfile, selfProfile] = await Promise.all([
      this.manager.resolveUserProfile(hostId),
      this.manager.resolveUserProfile(selfId),
    ]);
    const participants = new Map<string, CallParticipant>();
    if (hostId !== selfId) {
      participants.set(hostId, {
        userId: hostId,
        displayName: hostProfile.displayName,
        avatarUrl: hostProfile.avatarUrl,
        avatarEncryptionKey: hostProfile.avatarEncryptionKey,
        isUserAvatar: hostProfile.isUserAvatar,
        role: CallParticipantRole.HOST,
        connectionState: ParticipantConnectionState.CONNECTED,
        isAudioMuted: false,
        isVideoEnabled: false,
        isScreenSharing: false,
        isSpeaking: false,
        audioLevel: 0,
        joinedAt: Date.now(),
      });
    }
    participants.set(selfId, {
      userId: selfId,
      displayName: selfProfile.displayName ?? this.manager.getDisplayName(),
      avatarUrl: selfProfile.avatarUrl ?? this.manager.getAvatarUrl(),
      avatarEncryptionKey: selfProfile.avatarEncryptionKey,
      isUserAvatar: selfProfile.isUserAvatar,
      role: hostId === selfId ? CallParticipantRole.HOST : CallParticipantRole.PARTICIPANT,
      connectionState: ParticipantConnectionState.CONNECTING,
      isAudioMuted: false,
      isVideoEnabled: false,
      isScreenSharing: false,
      isSpeaking: false,
      audioLevel: 0,
      joinedAt: Date.now(),
    });

    const call = this.manager.createCallObject({
      callId: spaceId,
      conversationId,
      callType: CallType.GROUP_VIDEO,
      // The host rejoining their own Space is still its host.
      direction: hostId === selfId ? CallDirection.OUTGOING : CallDirection.INCOMING,
      callerId: hostId,
      calleeId: hostId === selfId ? undefined : selfId,
      isGroupCall: true,
      participants,
    });

    // Told to the system's call stack (Android); the join waits for it only when a phone call
    // is live.
    const line = beginSystemLine(call.callId, "joining", { video: true, speaker: true });

    this.manager.setCurrentCall(call);
    this.manager.updateCallState(CallState.CONNECTING);
    try {
      await this.joinGroupCall(line);
    } catch (error) {
      if (!this.manager.isLive(call)) return;
      this.manager.emit("call:error", { call, error: error as Error });
      await this.manager.endCallInternal(CallEndReason.ERROR);
    }
  }

  /**
   * Take a seat in the current call's Space and join its SFU room: media
   * permissions, TURN, the server's seat, signaling, the room. Joins with the
   * microphone off and the camera off — the host included — and starts the
   * heartbeat. Throws when it cannot; a call that ended meanwhile is left alone.
   */
  async joinGroupCall(line: SystemTelling | null = null): Promise<void> {
    const currentCall = this.manager.getCurrentCall();
    if (!currentCall) {
      throw new Error("No current call to join");
    }

    const spaceId = currentCall.callId;
    const conversationId = currentCall.conversationId;

    // Media permission gate (the microphone: a Space is joined listening and the
    // camera is asked for when the person turns it on) — FIRST,
    // before the TURN preflight (user-interactive waits precede TTL-bound
    // network preflights).
    await ensureMicrophonePermission();
    if (!this.manager.isLive(currentCall)) {
      console.log("[GroupCallHandler] Join aborted — call ended during permission gate");
      return;
    }

    // A phone call is live: the Space is joined only once the system has put it on hold. Not
    // held, it throws by name before the seat is taken.
    if (line?.otherCallLive) {
      await awaitSystemLine(currentCall.callId, line);
      if (!this.manager.isLive(currentCall)) return;
    }

    // Pre-flight TURN check. Ended during the TURN fetch: joining from here
    // would open the microphone for a call that is over, and ending "the
    // current call" on a TURN failure would end whichever call is current now.
    const turnCheck = await this.manager.getTurnService().ensureFresh(currentCall.callId);
    if (!this.manager.isLive(currentCall)) return;
    if (!turnCheck.ok) {
      throw new TurnUnavailableError(turnCheck.reason, turnCheck.cause);
    }

    const signaling = this.manager.getSignaling();
    if (!signaling) throw new Error("Signaling not initialized");

    // The server's seat, before any media: a full Space, a removed user or an
    // ended Space is told so here and never opens the microphone.
    const deviceId = await signaling.selfDeviceId();
    let joined;
    try {
      joined = await joinSpace({ spaceId, deviceId }, this.manager.getSpaceDeps());
    } catch (err) {
      throw new SpaceCallError(humanizeSpaceError(err, "SPACE-002"), err);
    }
    if (!this.manager.isLive(currentCall)) {
      void this.releaseSeat({ ...currentCall, space: { deviceId, seatKey: joined.seatKey } });
      return;
    }
    currentCall.space = { deviceId, seatKey: joined.seatKey };

    // Host frames (stage, video consent) are accepted only from the Space's
    // host, as the server's row names it. The room's frames reach this device
    // on its account's call-signal inbox from the seat's commit on: there is
    // no Space topic to subscribe to.
    signaling.setGroupCall(spaceId, conversationId, joined.space.host_user_id);

    // Everyone joins muted, the host included.
    currentCall.isLocalAudioMuted = true;
    this.manager.emit("call:started", currentCall);

    try {
      const sfuClient = this.manager.constructSFUClient();
      this.manager.setSFUClient(sfuClient);
      this.setupSFUHandlers(sfuClient);
      sfuClient.setReadmit(() => this.readmit(currentCall));

      // The connect deadline starts here, with the media negotiation: the call
      // has been CONNECTING since the tap, through the server's answers. An SFU that never welcomes this device ends the call at
      // CONNECT_TIMEOUT_MS, as before; CONNECTED clears it.
      this.manager.startConnectTimeout();
      await sfuClient.joinRoom(spaceId);
      // Ended while joining. SFUClient refuses to finish a join it has left
      // (CallMediaAfterEndError, caught below); this is the floor under that,
      // for any client that finished joining anyway.
      if (!this.manager.isLive(currentCall)) {
        await sfuClient.leaveRoom();
        return;
      }

      // Joined with nothing captured: no microphone track was ever on the
      // sender. The mute settles the gate's native side too (Android stops the
      // audio device module, so no recording indicator), and there is no camera
      // track to switch off.
      await sfuClient.setMuted(true);
      currentCall.isLocalVideoEnabled = false;

      const localStream = sfuClient.getLocalStream();
      if (localStream) {
        this.manager.emit("call:local_stream", localStream);
      }

      await signaling.sendParticipantJoin({
        callId: spaceId,
        conversationId,
        userId: this.manager.getUserId(),
        displayName: this.manager.getDisplayName(),
        avatarUrl: this.manager.getAvatarUrl(),
        action: "join",
        isAudioMuted: true,
        isVideoEnabled: false,
        timestamp: Date.now(),
      });

      // Ended while announcing: a heartbeat started now would beat for a dead
      // call — and, being the one heartbeat there is, stop a newer Space's.
      if (!this.manager.isLive(currentCall)) return;
      this.startHeartbeat(currentCall);
      console.log(`[GroupCallHandler] Joined Space: ${callTag(spaceId)}`);
    } catch (error) {
      // A failure of a call that already ended ends nothing (see P2P accept).
      if (!this.manager.isLive(currentCall)) return;
      console.error("[GroupCallHandler] Failed to join the Space room:", error);
      throw error;
    }
  }

  // ===========================================================================
  // The seat
  // ===========================================================================

  /**
   * Before the SFU client joins a lost room again: the seat asked for again,
   * which admits the person to the room (space-join, already seated or not).
   * A refusal — removed, the Space over — is the end (SfuReadmitRefusedError);
   * a failure to ask is a reconnect that failed, tried again.
   */
  private async readmit(call: Call): Promise<void> {
    const seat = call.space;
    // No seat to ask for again: nothing a retry changes.
    if (!seat) throw new SfuReadmitRefusedError(new Error("the call holds no seat"));
    let joined;
    try {
      joined = await joinSpace(
        { spaceId: call.callId, deviceId: seat.deviceId },
        this.manager.getSpaceDeps(),
      );
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      if (typeof code !== "string" || isTransientRpcCode(code)) throw err;
      throw new SfuReadmitRefusedError(err);
    }
    const regained = { deviceId: seat.deviceId, seatKey: joined.seatKey };
    if (this.manager.isLive(call)) {
      call.space = regained;
    } else {
      void this.releaseSeat({ ...call, space: regained });
    }
  }

  /**
   * The server said no to this device's seat: the call ends. Two of the answers
   * are not failures but the same facts `space.ended` and `space.kicked` report — the SFU's kick leads those events, so the answer can arrive
   * first — and end the call as the events do, with no error alert: the Space
   * is over (SPACE_ENDED), or this user was removed from it (KICKED, said as the
   * "removed" notice; the answer does not name who, so none is invented). A call
   * the event already ended makes the late answer a no-op. Any other refusal is
   * an error, said.
   */
  private async seatRefused(call: Call, err: unknown): Promise<void> {
    if (!this.manager.isLive(call)) return;
    const code = (err as { code?: unknown }).code;
    if (code === "SPACE_ENDED") {
      logger.info("space.kick_explained_by_end", { spaceId: call.callId, code });
      await this.manager.endCallInternal(CallEndReason.REMOTE_HANGUP, { fromServer: true });
      return;
    }
    if (code === "KICKED") {
      logger.info("space.kick_explained_by_end", { spaceId: call.callId, code });
      this.manager.emit("call:space_notice", {
        kind: "removed",
        spaceId: call.callId,
        byUserId: null,
      });
      await this.manager.endCallInternal(CallEndReason.REMOVED_FROM_SPACE, { fromServer: true });
      return;
    }
    this.manager.emit("call:error", {
      call,
      error: new SpaceCallError(humanizeSpaceError(err, "SPACE-002"), err),
    });
    await this.manager.endCallInternal(CallEndReason.REMOTE_HANGUP, { fromServer: true });
  }

  /**
   * Every 30 s while in the room. A seat the server no longer holds — freed
   * after a silence (the app was suspended), the user removed or out of the
   * group, the Space ended — is asked for again: the server says which, and
   * only a refusal ends the call here. A heartbeat or a re-join that could not
   * reach the server is not a refusal: it is logged, and the next beat asks
   * again (the server frees a seat after 90 s, three beats).
   */
  private startHeartbeat(call: Call): void {
    this.stopHeartbeat();
    const timer = setInterval(() => void this.beat(call), HEARTBEAT_MS);
    this.heartbeat = { callId: call.callId, timer };
  }

  private async beat(call: Call): Promise<void> {
    const seat = call.space;
    if (!seat || !this.manager.isLive(call)) {
      this.stopHeartbeat(call.callId);
      return;
    }
    const deps = this.manager.getSpaceDeps();
    let seated: boolean;
    try {
      seated = await heartbeatSpace({ spaceId: call.callId, deviceId: seat.deviceId }, deps);
    } catch (err) {
      logger.warn("space.heartbeat_failed", { spaceId: call.callId, error: String(err) });
      return;
    }
    if (seated || !this.manager.isLive(call)) return;
    logger.info("space.seat_lost", { spaceId: call.callId });
    try {
      const joined = await joinSpace({ spaceId: call.callId, deviceId: seat.deviceId }, deps);
      const regained = { deviceId: seat.deviceId, seatKey: joined.seatKey };
      if (this.manager.isLive(call)) {
        call.space = regained;
      } else {
        // Ended while the seat was asked for: give back the one just taken.
        void this.releaseSeat({ ...call, space: regained });
      }
    } catch (err) {
      if (!this.manager.isLive(call)) return;
      const code = (err as { code?: unknown }).code;
      if (typeof code !== "string" || isTransientRpcCode(code)) {
        // Could not ask — not "no". The next beat asks again.
        logger.warn("space.rejoin_unreached", { spaceId: call.callId, error: String(err) });
        return;
      }
      await this.seatRefused(call, err);
    }
  }

  /** Stop the heartbeat — only `callId`'s, when named, so a stale call never stops a newer one's. */
  stopHeartbeat(callId?: string): void {
    if (!this.heartbeat) return;
    if (callId && this.heartbeat.callId !== callId) return;
    clearInterval(this.heartbeat.timer);
    this.heartbeat = null;
  }

  /**
   * Free this device's seat — the call here ended by this device's choice.
   * Not awaited by the end: a seat a lost network could not free is freed by
   * space-reap within 150 s. Settles when the leave has (a failure is logged,
   * never thrown) — only an account teardown waits on it.
   */
  releaseSeat(call: Call): Promise<void> {
    const seat = call.space;
    if (!seat) return Promise.resolve();
    // The deps are resolved INSIDE the chain: a missing infra is a logged
    // failure of this leave, never a throw out of the call's end, which would
    // stop the media release behind it.
    return Promise.resolve()
      .then(() =>
        leaveSpace({ spaceId: call.callId, deviceId: seat.deviceId }, this.manager.getSpaceDeps()),
      )
      .catch((err: unknown) =>
        logger.warn("space.leave_failed", { spaceId: call.callId, error: String(err) }),
      );
  }

  /**
   * Record someone the SFU says is in the room. The SFU names peers by user id
   * only — no name, no picture — and announces everyone again after a
   * reconnect; so what is already known of a participant (name, picture, role)
   * is kept, the host stays the host, and a participant with no name yet gets
   * it from this device's own copy of their profile. This device is never one
   * of its own participants (the SFU's welcome lists it too).
   */
  private seatParticipant(call: Call, userId: string | undefined): void {
    if (!userId || userId === this.manager.getUserId()) return;
    const existing = call.participants.get(userId);
    const participant: CallParticipant = {
      ...existing,
      userId,
      role:
        existing?.role ??
        (userId === call.callerId ? CallParticipantRole.HOST : CallParticipantRole.PARTICIPANT),
      connectionState: ParticipantConnectionState.CONNECTED,
      // The SFU says nothing of media: a newcomer starts muted, camera off
      // (as everyone joins), and what this device already knows is kept.
      isAudioMuted: existing?.isAudioMuted ?? true,
      isVideoEnabled: existing?.isVideoEnabled ?? false,
      isScreenSharing: existing?.isScreenSharing ?? false,
      isSpeaking: existing?.isSpeaking ?? false,
      audioLevel: existing?.audioLevel ?? 0,
      joinedAt: existing?.joinedAt ?? Date.now(),
    };
    call.participants.set(userId, participant);
    this.manager.emit("call:participant_joined", { call, participant });
    if (!participant.displayName) void this.nameParticipant(call, userId);
  }

  private async nameParticipant(call: Call, userId: string): Promise<void> {
    const profile = await this.manager.resolveUserProfile(userId);
    const current = call.participants.get(userId);
    if (!current || !this.manager.isLive(call) || !profile.displayName) return;
    const participant: CallParticipant = {
      ...current,
      displayName: current.displayName ?? profile.displayName,
      avatarUrl: current.avatarUrl ?? profile.avatarUrl,
      avatarEncryptionKey: current.avatarEncryptionKey ?? profile.avatarEncryptionKey,
      isUserAvatar: current.isUserAvatar ?? profile.isUserAvatar,
    };
    call.participants.set(userId, participant);
    this.manager.emit("call:participant_joined", { call, participant });
  }

  // ===========================================================================
  // SFU Event Handlers
  // ===========================================================================

  /**
   * Setup SFU event handlers
   */
  private setupSFUHandlers(sfuClient: SFUClient): void {
    sfuClient.on("connected", ({ roomId, participantId, participants }) => {
      const currentCall = this.manager.getCurrentCall();
      if (!currentCall) return;

      console.log(
        `[GroupCallHandler] SFU connected to room ${callTag(roomId)}, participants: ${participants.length}`,
      );
      // The FIRST connection only: an SFU reconnect resumes the same call, and
      // must not restart the recorded duration.
      currentCall.connectedAt ??= Date.now();
      this.manager.updateCallState(CallState.CONNECTED);

      // Who is already in the room. An SFU reconnect re-announces them all;
      // each keeps what is already known of them (seatParticipant).
      for (const p of participants) this.seatParticipant(currentCall, p.userId);
    });

    sfuClient.on("remote:stream", ({ participantId, stream }) => {
      console.log(`[GroupCallHandler] SFU remote:stream received:`, {
        participantId,
        streamId: stream?.id,
        audioTracks: stream?.getAudioTracks?.()?.length || 0,
        videoTracks: stream?.getVideoTracks?.()?.length || 0,
      });

      this.manager.emit("call:remote_stream", { userId: participantId, stream });
    });

    sfuClient.on("remote:stream_removed", ({ participantId }) => {
      const currentCall = this.manager.getCurrentCall();
      if (!currentCall) return;
      this.manager.emit("call:remote_stream_removed", {
        callId: currentCall.callId,
        userId: participantId,
      });
    });

    sfuClient.on("participant:joined", ({ participant }) => {
      const currentCall = this.manager.getCurrentCall();
      if (!currentCall) return;

      this.seatParticipant(currentCall, participant.userId);
    });

    sfuClient.on("participant:speaking", ({ participantId, isSpeaking, audioLevel }) => {
      this.manager.emit("call:participant_speaking", {
        userId: participantId,
        isSpeaking,
        audioLevel,
      });
    });

    sfuClient.on("participant:left", ({ participantId }) => {
      const currentCall = this.manager.getCurrentCall();
      if (!currentCall) return;

      currentCall.participants.delete(participantId);
      this.manager.emit("call:participant_left", { call: currentCall, userId: participantId });
      console.log(
        `[GroupCallHandler] Participant left, remaining: ${currentCall.participants.size}`,
      );
    });

    sfuClient.on("disconnected", ({ roomId, reason, error }) => {
      logger.info("space.sfu_disconnected", { reason });
      if (reason === "user_left") return;

      const currentCall = this.manager.getCurrentCall();
      if (!currentCall || currentCall.callId !== roomId) return;

      if (reason === "refused" && error instanceof SfuReadmitRefusedError) {
        void this.seatRefused(currentCall, error.cause);
        return;
      }
      void this.manager.endCallInternal(CallEndReason.CONNECTION_FAILED);
    });

    // The SFU no longer forwards someone's audio — a moderator's mute, or off
    // the stage. Shown muted whatever their app says of itself; when it
    // forwards again, what their own microphone is decides (call.mute).
    sfuClient.on("participant:state", ({ userId, kind, enabled, forced }) => {
      if (!forced || kind !== "audio" || enabled) return;
      const currentCall = this.manager.getCurrentCall();
      if (!currentCall || userId === this.manager.getUserId()) return;
      const participant = currentCall.participants.get(userId);
      if (!participant || participant.isAudioMuted) return;
      const silenced = { ...participant, isAudioMuted: true };
      currentCall.participants.set(userId, silenced);
      this.manager.emit("call:participant_joined", { call: currentCall, participant: silenced });
    });

    sfuClient.on("error", ({ error, context }) => {
      console.error(`[GroupCallHandler] SFU error (${context}):`, error);
      this.manager.emit("call:error", { call: this.manager.getCurrentCall(), error });
    });
  }
}
