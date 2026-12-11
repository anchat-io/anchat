/**
 * The pairs of a mesh call: one peer connection per party, each with its own
 * role, state and timers (design 1.2 item 2 / 1.3).
 *
 * In a 1:1 call one connection IS the call: its "failed" ends the call, its
 * "disconnected" makes the whole call reconnect, and the timers are the call's.
 * Here a pair failing drops that pair only; the call's state is the aggregate
 * (`aggregateState`), and the server decides partyhood (a silent device is
 * reaped after 90 s). Each pair has its own connect deadline, its own ICE
 * restart (the 1:1 rule of who restarts, per pair) and its own reconnect bound.
 */

import { logger } from "@/infrastructure/logger";
import {
  CONNECT_TIMEOUT_MS,
  ICE_RESTART_DELAY_MS,
  RECONNECT_TIMEOUT_MS,
} from "@/calling/managers/constants";
import { isPolite, restartsIce, type PairRole, type PairState } from "./meshTopology";

/** The part of WebRTCManager a pair uses. */
export interface PairWebRTC {
  createPeerConnection(
    peerId: string,
    opts?: { polite?: boolean; answersFirstOffer?: boolean },
  ): Promise<unknown>;
  closePeerConnection(peerId: string): void;
  getPeerConnection(
    peerId: string,
  ): { signalingState: string; remoteDescription: unknown; connectionState?: string } | undefined;
  rollbackNegotiation(peerId: string): Promise<void>;
  createOffer(peerId: string): Promise<RTCSessionDescriptionInit>;
  handleRemoteOffer(
    peerId: string,
    offer: RTCSessionDescriptionInit,
  ): Promise<RTCSessionDescriptionInit | null>;
  handleRemoteAnswer(peerId: string, answer: RTCSessionDescriptionInit): Promise<boolean>;
  addIceCandidate(peerId: string, candidate: RTCIceCandidateInit): Promise<void>;
  renegotiate(
    peerId: string,
    opts?: { iceRestart?: boolean },
  ): Promise<RTCSessionDescriptionInit | null>;
  attemptIceRestart(peerId: string): Promise<RTCSessionDescriptionInit | null>;
  canAttemptIceRestart(peerId: string): boolean;
  resetIceRestartAttempts(peerId: string): void;
  applyVideoSenderPolicy(peerId: string): Promise<void>;
  sendingKinds(peerId: string): Array<"audio" | "video">;
  ensureReceiving(peerId: string, kinds: readonly ("audio" | "video")[]): boolean;
}

export interface Pair {
  userId: string;
  role: PairRole;
  state: PairState;
  connectedOnce: boolean;
  /** The peer's join this pair runs on. */
  joinSeq: number | null;
  connectTimer: ReturnType<typeof setTimeout> | null;
  restartTimer: ReturnType<typeof setTimeout> | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  /** ICE that arrived before the pair could take it. */
  pendingIce: RTCIceCandidateInit[];
  /** The peer asked for an offer while this side's own was still out: made once it is answered. */
  renegotiateOwed: boolean;
  /**
   * This side's connection number with the person, for the offers it makes on this pair
   * (`offerNumber`): a pair set up again under the same join is a new connection.
   */
  conn: number;
  /**
   * The number of this side's last offer on the pair, within its connection. On the wire
   * it is `offerWireSeq(conn, offerSeq)`; the answer names the offer it answers
   * (`answersOffer`), and is applied only to that one (`MeshCallHandler.onAnswer`).
   */
  offerSeq: number;
  /** The offer of this side's that is out and not answered yet, by its wire number. */
  outstandingOffer: number | null;
  /** Whether that offer is an ICE restart: rolled back by a polite collision, it is made again. */
  outstandingRestart: boolean;
  /** Recoveries since the pair's negotiation last succeeded (bounded). */
  recoveries: number;
}

/** What the pairs tell their owner. */
export interface PairEvents {
  /** A pair's state moved: the call's aggregate may have. */
  changed(userId: string): void;
  /** A pair gave up (no restart left, or never connected in time). */
  lost(userId: string, why: "failed" | "connect_timeout" | "reconnect_timeout"): void;
  /**
   * This side's ICE restart of the pair is due. The owner makes and sends the
   * offer on the pair's negotiation lane (`MeshNegotiation`), never beside it.
   */
  restartDue(userId: string): void;
  /** A pair connected for the first time: the party can be told this phone's media state. */
  firstConnected(userId: string): void;
}

export class MeshPairs {
  private readonly pairs = new Map<string, Pair>();
  /** Candidates from a party whose offer has not opened a pair yet. */
  private readonly early = new Map<string, RTCIceCandidateInit[]>();

  constructor(
    private readonly webrtc: () => PairWebRTC | null,
    private readonly events: PairEvents,
  ) {}

  get(userId: string): Pair | undefined {
    return this.pairs.get(userId);
  }

  all(): Pair[] {
    return [...this.pairs.values()];
  }

  count(): number {
    return this.pairs.size;
  }

  /**
   * Hold a pair over a connection that already exists: the 1:1 connection the
   * mesh grew from, with the roles it had (the caller offered), under the other
   * origin party's join (`joinSeq`, its seat's).
   */
  adopt(userId: string, role: PairRole, connected: boolean, joinSeq: number): Pair {
    const pair = this.blank(userId, role, joinSeq);
    pair.state = connected ? "connected" : "connecting";
    pair.connectedOnce = connected;
    this.pairs.set(userId, pair);
    if (!connected) this.armConnectDeadline(pair);
    return pair;
  }

  /** A new pair: its connection is made now, polite when this side answers. */
  async open(userId: string, role: PairRole, joinSeq: number | null): Promise<Pair> {
    const webrtc = this.webrtc();
    if (!webrtc) throw new Error("[MeshPairs] no WebRTC manager for a new pair");
    // The candidates that came ahead of this pair's offer are its own: taken
    // before the old pair (if any) is closed, which forgets them.
    const early = this.early.get(userId) ?? [];
    this.close(userId);
    const pair = this.blank(userId, role, joinSeq);
    pair.pendingIce.push(...early);
    this.pairs.set(userId, pair);
    // The answerer's first description is its answer: its audio sender is the
    // offer's audio section, even while muted (WebRTCManager.openOfferedAudio).
    await webrtc.createPeerConnection(userId, {
      polite: isPolite(role),
      answersFirstOffer: role === "answerer",
    });
    webrtc.resetIceRestartAttempts(userId);
    this.armConnectDeadline(pair);
    return pair;
  }

  /** The pair is over here: its connection and its timers go. */
  close(userId: string): void {
    this.early.delete(userId);
    const pair = this.pairs.get(userId);
    if (!pair) return;
    this.clearTimers(pair);
    this.pairs.delete(userId);
    this.webrtc()?.closePeerConnection(userId);
  }

  closeAll(): void {
    for (const userId of [...this.pairs.keys()]) this.close(userId);
    this.early.clear();
  }

  /** Candidates the pair could not take yet are added once it has a remote description. */
  async addIce(userId: string, candidate: RTCIceCandidateInit): Promise<void> {
    const pair = this.pairs.get(userId);
    const webrtc = this.webrtc();
    if (!webrtc) return;
    if (!pair) {
      this.early.set(userId, [...(this.early.get(userId) ?? []), candidate]);
      return;
    }
    if (!webrtc.getPeerConnection(userId)?.remoteDescription) {
      pair.pendingIce.push(candidate);
      return;
    }
    await webrtc.addIceCandidate(userId, candidate);
  }

  async flushIce(userId: string): Promise<void> {
    const pair = this.pairs.get(userId);
    const webrtc = this.webrtc();
    if (!pair || !webrtc) return;
    const queued = pair.pendingIce.splice(0);
    for (const c of queued) await webrtc.addIceCandidate(userId, c);
  }

  /** A pair's connection state, as WebRTCManager reports it. */
  onConnectionState(userId: string, state: string): void {
    const pair = this.pairs.get(userId);
    const webrtc = this.webrtc();
    if (!pair || !webrtc) return;
    if (state === "connected") {
      this.clearTimers(pair);
      pair.state = "connected";
      const first = !pair.connectedOnce;
      pair.connectedOnce = true;
      webrtc.resetIceRestartAttempts(userId);
      void webrtc.applyVideoSenderPolicy(userId);
      if (first) this.events.firstConnected(userId);
    } else if (state === "disconnected") {
      pair.state = pair.connectedOnce ? "reconnecting" : "connecting";
      this.restart(pair);
    } else if (state === "failed") {
      if (!webrtc.canAttemptIceRestart(userId)) {
        this.events.lost(userId, "failed");
        return;
      }
      pair.state = pair.connectedOnce ? "reconnecting" : "connecting";
      this.restart(pair);
    } else {
      return;
    }
    this.events.changed(userId);
  }

  /**
   * Restart this pair's ICE when this side is the one that restarts; bounded
   * by the reconnect timeout either way (a restart that never comes from the
   * other side loses the pair, not the call).
   */
  restart(pair: Pair): void {
    this.armReconnectBound(pair);
    if (!restartsIce(pair.role, pair.connectedOnce)) {
      logger.info("call.mesh.ice_restart_left_to_peer", { role: pair.role });
      return;
    }
    if (pair.restartTimer) clearTimeout(pair.restartTimer);
    pair.restartTimer = setTimeout(() => {
      pair.restartTimer = null;
      if (this.pairs.get(pair.userId) === pair) this.events.restartDue(pair.userId);
    }, ICE_RESTART_DELAY_MS);
  }

  private armConnectDeadline(pair: Pair): void {
    pair.connectTimer = setTimeout(() => {
      pair.connectTimer = null;
      if (this.pairs.get(pair.userId) === pair && !pair.connectedOnce) {
        this.events.lost(pair.userId, "connect_timeout");
      }
    }, CONNECT_TIMEOUT_MS);
  }

  private armReconnectBound(pair: Pair): void {
    if (pair.reconnectTimer) return;
    pair.reconnectTimer = setTimeout(() => {
      pair.reconnectTimer = null;
      if (this.pairs.get(pair.userId) === pair && pair.state !== "connected") {
        this.events.lost(pair.userId, "reconnect_timeout");
      }
    }, RECONNECT_TIMEOUT_MS);
  }

  private clearTimers(pair: Pair): void {
    for (const key of ["connectTimer", "restartTimer", "reconnectTimer"] as const) {
      const timer = pair[key];
      if (timer) clearTimeout(timer);
      pair[key] = null;
    }
  }

  private blank(userId: string, role: PairRole, joinSeq: number | null): Pair {
    return {
      userId,
      role,
      state: "connecting",
      connectedOnce: false,
      joinSeq,
      connectTimer: null,
      restartTimer: null,
      reconnectTimer: null,
      pendingIce: [],
      renegotiateOwed: false,
      conn: 0,
      offerSeq: 0,
      outstandingOffer: null,
      outstandingRestart: false,
      recoveries: 0,
    };
  }
}
