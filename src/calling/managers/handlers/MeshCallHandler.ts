/**
 * Mesh Call Handler — a call of up to 4, one peer connection per pair, end to
 * end per pair (design 1.2-1.4; anonymous seats
 * and frames over doors).
 *
 * Beside P2PCallHandler (a 1:1 call) and GroupCallHandler (a Space), never
 * inside them. A mesh call starts one of two ways:
 * - `adoptFromDirect`: this phone was in the 1:1 call someone added people to,
 *   and BOTH origin seats are joined (the 1:1 stays the 1:1 until then).
 *   The 1:1 handler lets go (`releaseToMesh`: its listeners and timers, nothing
 *   closed, nothing sent) and this one takes the SAME connection, the same
 *   sessions and the same mute/camera/speaker state. The other party keeps
 *   talking without a gap.
 * - `startAsJoiner`: this phone was added and answered. It offers to every
 *   party joined in its join's answer (`offerTargets`): the joiner offers. A
 *   party whose device this phone does not know yet is offered to on every
 *   device of its roster, and its answer names the device (`MeshSignaling`).
 *   `rejoined` is the same after a re-bind of this device's own seat.
 *
 * From then on: a party's join gives a pair when its offer comes; a party's
 * leave closes its pair; the camera's budget per connection is set again on
 * every change of the number of pairs (`meshSendBudget`).
 *
 * NEGOTIATION, ONE STEP AT A TIME PER PAIR. Every frame of a
 * party and every offer of this phone's to it runs on that pair's lane
 * (`MeshNegotiation`), after the step before it. An offer carries its number on
 * the pair (`offerSeq`) and the answer names the offer it answers
 * (`answersOffer`): an answer is applied only to the offer it was made for. A
 * collision of two offers is perfect negotiation's: the polite side (the
 * answerer, `isPolite`) rolls its own back and answers, the impolite side
 * ignores the colliding offer. A step that fails is logged by name with the
 * signaling state, and the pair recovers by a fresh offer from the side whose
 * turn it is (`recover`), bounded (`MESH_NEGOTIATION_MAX_RECOVERIES`). A frame
 * without the numbers (a build before them) is handled as before.
 */

import { logger } from "@/infrastructure/logger";
import type { MeshInbound, MeshParty, MeshSignaling } from "@/calling/mesh/MeshSignaling";
import { MeshPairs, type Pair, type PairWebRTC } from "@/calling/mesh/meshPairs";
import {
  MESH_NEGOTIATION_MAX_RECOVERIES,
  MeshNegotiation,
  MeshNegotiationStalledError,
} from "@/calling/mesh/meshNegotiation";
import { judgeJoinEpoch, offerTargets, type PairRole } from "@/calling/mesh/meshTopology";
import type { LocalProfile } from "@/calling/mesh/meshParticipants";
import { meshSendBudget } from "@/calling/media/videoSenderPolicy";
import { MeshMedia } from "@/calling/mesh/meshMedia";
import { MeshScreen } from "@/calling/mesh/meshScreen";
import { serializeSdpForWire } from "../utils/sdpUtils";
import { CallState, isDepartingTile, type Call, type MeshPartyStatus } from "../../types/CallTypes";
import type { LeftReason } from "@/calling/mesh/groupCallWire";
import {
  judgeOffer,
  mLinesFollow,
  offerPlace,
  offerWireSeq,
  type OfferPlace,
  type OfferVerdict,
} from "@/calling/mesh/offerNumber";
import type { WebRTCManager } from "../WebRTCManager";
import type { CallSignaling } from "../CallSignaling";

/** How long a "Didn't answer" tile stays before it leaves the call screen. */
export const NO_ANSWER_SHOWN_MS = 3000;

/** What the mesh handler needs of CallManager. */
export interface MeshHost {
  getUserId(): string;
  getCurrentCall(): Call | null;
  setCurrentCall(call: Call | null): void;
  updateCallState(state: CallState): void;
  emit(event: string, ...args: unknown[]): boolean;
  getWebRTCManager(): WebRTCManager | null;
  getSignaling(): CallSignaling | null;
  resolveUserProfile(userId: string): Promise<LocalProfile>;
  /** Every per-call timer of the 1:1 path, cleared at the handover. */
  clearCallTimers(): void;
}

/** The 1:1 handler's half of the handover. */
export interface DirectRelease {
  releaseToMesh(callId: string): void;
}

export class MeshCallHandler {
  private readonly pairs: MeshPairs;
  private readonly negotiation: MeshNegotiation;
  private selfJoinSeq = 1;
  private call: Call | null = null;
  /** This side's next connection number with each person (`offerNumber`). */
  private readonly nextConn = new Map<string, number>();
  /**
   * The last offer applied from each person, under the join it came on: later offers are
   * judged against it (`judgeOffer`), whichever pair is open now.
   */
  private readonly lastOffer = new Map<string, OfferPlace & { joinSeq: number }>();
  private readonly noAnswerTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly media: MeshMedia;
  /** Each party's remote stream, while its pair holds it. */
  private readonly remoteStreams = new Map<string, MediaStream>();
  private readonly screen: MeshScreen;

  constructor(private readonly host: MeshHost) {
    this.negotiation = new MeshNegotiation((peerId, step, error) =>
      this.onStepFailed(peerId, step, error),
    );
    this.screen = new MeshScreen(
      host,
      () => this.current(),
      userId => this.remoteStreams.get(userId),
      userId => this.isHeld(userId),
    );
    this.media = new MeshMedia({
      candidate: (peerId, candidate) => this.sendPairFrame(peerId, "call.mesh.ice", { candidate }),
      connectionState: (peerId, state) => this.pairs.onConnectionState(peerId, state),
      negotiationNeeded: peerId =>
        this.negotiation.run(peerId, "negotiation_needed", () => this.onNegotiationNeeded(peerId)),
      remoteStream: (peerId, stream) => this.onRemoteStream(peerId, stream),
      speaking: (userId, isSpeaking, audioLevel) =>
        this.host.emit("call:participant_speaking", { userId, isSpeaking, audioLevel }),
      error: error => this.host.emit("call:error", { call: this.current(), error }),
    });
    this.pairs = new MeshPairs(() => host.getWebRTCManager() as PairWebRTC | null, {
      changed: userId => this.onPairChanged(userId),
      lost: (userId, why) => this.onPairLost(userId, why),
      restartDue: userId => {
        void this.negotiation.run(userId, "ice_restart", () => this.sendRestart(userId));
      },
      firstConnected: userId => this.tellOwnMedia(userId),
    });
  }

  /**
   * A party newly connected learns this phone's mute and camera now: the state is otherwise
   * sent only when it changes, to the parties joined then, so a mute from before the party's
   * join never reached it. MUTATION (not sent): a late joiner shows a muted person unmuted.
   */
  private tellOwnMedia(userId: string): void {
    const call = this.current();
    const signaling = this.host.getSignaling();
    if (!call || !signaling) return;
    signaling
      .sendOwnMediaTo(call.callId, userId)
      .catch((error: unknown) =>
        logger.warn("call.mesh.own_media_unsent", { error: String(error) }),
      );
  }

  /** The mesh call this handler holds, if it is still the current call. */
  current(): Call | null {
    const call = this.host.getCurrentCall();
    return call && call === this.call ? call : null;
  }

  /** Whether `call` is the mesh call this handler took (it may have ended since). */
  held(call: Call): boolean {
    return this.call === call;
  }

  /** How many pairs this phone holds: what the camera's budget is set from. */
  pairCount(): number {
    return this.pairs.count();
  }

  /**
   * The 1:1 call `originCallId` is now the mesh call `meshCallId`.
   * A new Call object takes the old one's place: every await of the 1:1 path
   * still running tests `isLive(itsCall)` and stops on its own.
   */
  async adoptFromDirect(
    direct: DirectRelease,
    origin: Call,
    meshCallId: string,
    rung: readonly string[],
    joins: { self: number; peer: number },
  ): Promise<Call> {
    const signaling = this.host.getSignaling();
    const webrtc = this.host.getWebRTCManager();
    const peer = origin.direction === "OUTGOING" ? origin.calleeId : origin.callerId;
    if (!signaling || !webrtc || !peer) {
      throw new Error(`[MeshCallHandler] the 1:1 call ${origin.callId} has nothing to hand over`);
    }
    direct.releaseToMesh(origin.callId);
    this.host.clearCallTimers();
    const mesh = signaling.handOverToMesh(origin.callId, meshCallId, joins.peer);
    const call: Call = {
      ...origin,
      callId: meshCallId,
      mesh: { originCallId: origin.callId, ringConversationId: null, ringId: null },
      participants: new Map(origin.participants),
    };
    this.call = call;
    this.selfJoinSeq = joins.self;
    this.host.setCurrentCall(call);
    // The screen and the audio owner hear of the new call object at once (its
    // state is the 1:1's: nothing transitions, nothing re-arms).
    this.host.updateCallState(call.state);
    this.wire(webrtc);
    // The caller offered the 1:1 call; it is this pair's offerer still.
    const role: PairRole = origin.direction === "OUTGOING" ? "offerer" : "answerer";
    this.pairs.adopt(peer, role, origin.state === CallState.CONNECTED, joins.peer);
    // The adopted connection is this pair's connection 0 on both phones: a connection this
    // side opens later (a repair) is numbered above it, and an offer of a later connection of
    // theirs is read as one.
    // MUTATION: not recorded — the first repair is numbered 0 again and dropped as stale.
    this.nextConn.set(peer, 1);
    if (role === "answerer") {
      this.lastOffer.set(peer, { conn: 0, n: 0, joinSeq: joins.peer });
    }
    this.setStatus(peer, origin.state === CallState.CONNECTED ? "connected" : "connecting");
    for (const userId of rung) await this.partyRung(mesh, userId);
    await this.applyBudget();
    this.publishState();
    return call;
  }

  /**
   * This phone was added and answered: its join's answer says which seats are
   * joined, under which joins, and the roster whose each is. It offers to each
   * of them (the later joiner offers).
   */
  async startAsJoiner(
    call: Call,
    mesh: MeshSignaling,
    selfJoinSeq: number,
    joined: readonly MeshParty[],
  ): Promise<void> {
    const webrtc = this.host.getWebRTCManager();
    if (!webrtc) throw new Error("[MeshCallHandler] no WebRTC manager to join with");
    this.call = call;
    this.selfJoinSeq = selfJoinSeq;
    this.wire(webrtc);
    await this.offerToJoined(mesh, joined);
  }

  /**
   * This device took its own seat again (a re-bind, item 9: its beats did not
   * reach the server and the seat went SILENT): a new join, so every pair is made
   * again, and this phone — now the later joiner of every pair — offers.
   */
  async rejoined(
    mesh: MeshSignaling,
    selfJoinSeq: number,
    joined: readonly MeshParty[],
  ): Promise<void> {
    if (!this.current()) return;
    logger.info("call.mesh.rejoined", { pairs: this.pairs.count() });
    this.negotiation.clear();
    this.pairs.closeAll();
    this.remoteStreams.clear();
    this.selfJoinSeq = selfJoinSeq;
    await this.offerToJoined(mesh, joined);
  }

  private async offerToJoined(mesh: MeshSignaling, joined: readonly MeshParty[]): Promise<void> {
    for (const party of joined) await mesh.partyJoined(party);
    const targets = offerTargets(joined, this.host.getUserId());
    await this.applyBudgetFor(targets.length);
    for (const userId of targets) {
      const joinSeq = mesh.party(userId)?.joinSeq ?? null;
      await this.negotiation.run(userId, "offer", () => this.offerTo(userId, joinSeq));
    }
    this.publishState();
  }

  /**
   * A party joined (or joined again) under `joinSeq`: a join after this phone's,
   * so its offer opens the pair. Its device names itself with that offer.
   */
  async partyJoined(party: MeshParty): Promise<void> {
    const mesh = this.meshSignaling();
    if (!mesh || party.userId === this.host.getUserId()) return;
    const released = await mesh.partyJoined(party);
    this.setStatus(party.userId, "connecting");
    for (const frame of released) await this.onFrame(frame);
  }

  /** The parties this phone holds, but itself: what a state is compared with. */
  heldParties(): Map<string, MeshParty> {
    const mesh = this.meshSignaling();
    const held = new Map<string, MeshParty>();
    for (const userId of mesh?.partyIds() ?? []) {
      const party = mesh?.party(userId);
      if (party) held.set(userId, party);
    }
    return held;
  }

  /** Whether `userId` is a party this phone holds now (rung or joined). */
  private isHeld(userId: string): boolean {
    return this.meshSignaling()?.party(userId) !== undefined;
  }

  /**
   * A queued step for a party that is no longer held: dropped by name, nothing opened and
   * no tile set. False when the party is held.
   */
  private droppedFor(userId: string, step: string): boolean {
    if (this.isHeld(userId)) return false;
    logger.info("call.mesh.step_dropped", { why: "party not held", step });
    return true;
  }

  /**
   * The parties held joined (under the join given) with no pair at all: what the beat's
   * repair looks at (`MeshCalls`).
   */
  unpaired(): Array<{ userId: string; joinSeq: number }> {
    const out: Array<{ userId: string; joinSeq: number }> = [];
    for (const [userId, party] of this.heldParties()) {
      if (party.joinSeq !== null && !this.pairs.get(userId)) {
        out.push({ userId, joinSeq: party.joinSeq });
      }
    }
    return out;
  }

  /**
   * A joined party has had no pair for two beats: the later joiner of the two offers
   * afresh on the pair's lane (`offer`); the earlier one asks it to (`ask`, a recover
   * request). Nothing when the party is not held joined or a pair exists by now.
   */
  async repair(userId: string, role: "offer" | "ask"): Promise<void> {
    const party = this.meshSignaling()?.party(userId);
    if (!this.current() || !party || party.joinSeq === null || this.pairs.get(userId)) return;
    const joinSeq = party.joinSeq;
    if (role === "offer") {
      await this.negotiation.run(userId, "repair", () => this.offerTo(userId, joinSeq));
      return;
    }
    await this.sendPairFrame(userId, "call.mesh.renegotiate", { kinds: [], recover: true });
  }

  /** This phone offers the pair with `userId`: it is the later joiner of the two. On its lane. */
  private async offerTo(userId: string, joinSeq: number | null): Promise<void> {
    const webrtc = this.host.getWebRTCManager();
    if (!webrtc || !this.current()) return;
    // MUTATION: no guard — a party that left while this offer waited on its lane gets a
    // pair and a "Reconnecting…" tile nothing removes.
    if (this.droppedFor(userId, "offer")) return;
    this.setStatus(userId, "connecting");
    const pair = await this.pairs.open(userId, "offerer", joinSeq);
    // A new connection: its offers carry its own number, so the other side can tell
    // them from a connection of this side's that came before.
    pair.conn = this.nextConn.get(userId) ?? 0;
    this.nextConn.set(userId, pair.conn + 1);
    const offer = await webrtc.createOffer(userId);
    await this.sendOffer(pair, offer, false);
  }

  /**
   * Send an offer this side made and set on the pair: it gets the pair's next
   * number, and it is the offer out until its answer comes (or a newer one of
   * this side's replaces it, or a collision rolls it back).
   */
  private async sendOffer(
    pair: Pair,
    offer: RTCSessionDescriptionInit,
    restart: boolean,
  ): Promise<void> {
    pair.offerSeq += 1;
    const offerSeq = offerWireSeq(pair.conn, pair.offerSeq);
    pair.outstandingOffer = offerSeq;
    pair.outstandingRestart = restart;
    await this.sendPairFrame(pair.userId, "call.mesh.offer", {
      sdp: wire(offer),
      offerSeq,
    });
  }

  /** A renegotiation offer, set on the pair; making none is this step's failure. */
  private async renegotiateOffer(
    peerId: string,
    opts?: { iceRestart?: boolean },
  ): Promise<RTCSessionDescriptionInit> {
    const webrtc = this.host.getWebRTCManager();
    if (!webrtc) throw new Error("[MeshCallHandler] no WebRTC manager to offer with");
    const offer = await webrtc.renegotiate(peerId, opts);
    if (!offer) {
      throw new Error(
        `[MeshCallHandler] no renegotiation offer made (signalingState=${
          webrtc.getPeerConnection(peerId)?.signalingState ?? "no connection"
        })`,
      );
    }
    return offer;
  }

  /**
   * The seats live in the call that this phone shows nobody on (`unnamed`): each a tile
   * with no name and no picture, never a pair. Nobody in the call is hidden from it.
   */
  showUnnamed(seatIds: readonly string[]): void {
    if (!this.current()) return;
    this.screen.setUnnamed(seatIds);
    this.publishState();
  }

  /** `userId` is rung into this call (a seat ringing, whose the roster says). */
  async partyRung(mesh: MeshSignaling, userId: string): Promise<void> {
    await mesh.partyJoined({ userId, deviceId: null, joinSeq: null });
    this.setStatus(userId, "ringing");
  }

  /** `userId`'s seat is gone: left, declined, missed, silent, or the call ended. */
  async partyLeft(userId: string, answered: boolean, reason: LeftReason | null): Promise<void> {
    const call = this.current();
    if (!call) return;
    this.pairs.close(userId);
    this.negotiation.forget(userId);
    this.remoteStreams.delete(userId);
    await this.meshSignaling()?.partyLeft(userId);
    if (answered) call.participants.delete(userId);
    else {
      // "Didn't answer" (or "Declined") for a moment, then the tile goes and its
      // seat is free again.
      this.setStatus(userId, reason === "DECLINED" ? "declined" : "no_answer");
      this.scheduleNoAnswerRemoval(call.callId, userId);
    }
    this.host.emit("call:participant_left", { call, userId });
    await this.applyBudget();
    this.publishState();
  }

  /**
   * `userId` said it left under `joinSeq` (`group.leave`, from its joined device):
   * its pair is closed now — its media is gone, and waiting for ICE to say so held
   * the tile on "connecting" until `reconnect_timeout`. The
   * party stays held, its tile with it, until the server's state says its seat is
   * gone (`partyLeft`): the frame removes nobody. False when this phone holds no
   * such join of theirs (a leave of an earlier join closes nothing of a later one).
   */
  partyLeaving(userId: string, joinSeq: number): boolean {
    if (!this.current()) return false;
    const party = this.meshSignaling()?.party(userId);
    if (!party || party.joinSeq !== joinSeq) return false;
    this.pairs.close(userId);
    this.remoteStreams.delete(userId);
    this.setStatus(userId, "reconnecting");
    void this.applyBudget();
    this.publishState();
    return true;
  }

  /**
   * An opened pair frame from a party (CallSignaling `mesh_frame`), handled on
   * that pair's lane after every step queued before it. Settles once handled;
   * a failure is the lane's (`onStepFailed`).
   */
  async onFrame(inbound: MeshInbound): Promise<void> {
    const { from, data } = inbound;
    if (!this.current() || !this.host.getWebRTCManager() || typeof data.joinSeq !== "number") {
      return;
    }
    const joinSeq = data.joinSeq;
    return this.negotiation.run(from, String(data.type), () =>
      this.applyFrame(from, data, joinSeq),
    );
  }

  /** One frame of `from`'s, in its turn on the pair's lane. */
  private async applyFrame(
    from: string,
    data: Record<string, unknown>,
    joinSeq: number,
  ): Promise<void> {
    const call = this.current();
    const webrtc = this.host.getWebRTCManager();
    if (!call || !webrtc) return;
    const pair = this.pairs.get(from);
    if (!pair && data.type === "call.mesh.ice") {
      // A joiner's candidates leave while its offer is still gathering, so they
      // come first, the first of them as the pair's handshake. Kept for the
      // pair its offer opens (MeshPairs' early candidates), not judged against
      // a join this phone holds no pair for.
      return this.pairs.addIce(from, JSON.parse(String(data.candidate)));
    }
    if (!pair && data.type === "call.mesh.renegotiate" && data.recover === true) {
      // A repair's ask (the party is the earlier joiner, and holds no pair with this
      // phone either): only under the join this phone holds for them.
      if (this.meshSignaling()?.party(from)?.joinSeq !== joinSeq) {
        logger.info("call.mesh.stale_join_frame", { callId: call.callId, type: String(data.type) });
        return;
      }
      return this.onRenegotiateRequest(from, data.kinds, true);
    }
    if (!pair && data.type === "call.mesh.offer" && joinSeq < this.selfJoinSeq) {
      // A first offer comes only from the later joiner (the server's order): one from a
      // party that joined before this phone is no pair's — a frame of an earlier stay,
      // delivered again, opens nothing.
      // MUTATION: accepted — a replayed offer of a first stay opens a pair that never connects.
      logger.info("call.mesh.frame_dropped", { reason: "a first offer from an earlier joiner" });
      return;
    }
    const epoch = judgeJoinEpoch(pair?.joinSeq ?? null, joinSeq);
    if (epoch === "stale" || (epoch === "newer" && data.type !== "call.mesh.offer")) {
      logger.info("call.mesh.stale_join_frame", { callId: call.callId, type: String(data.type) });
      return;
    }
    switch (data.type) {
      case "call.mesh.offer": {
        const offerSeq = typeof data.offerSeq === "number" ? data.offerSeq : null;
        const verdict = offerSeq === null ? "first" : this.judgeOfferFrom(from, joinSeq, offerSeq);
        if (verdict === "stale") {
          // An older connection's offer, or one this connection already passed.
          // MUTATION: applied — the newer connection refuses it and the pair breaks.
          logger.info("call.mesh.frame_dropped", {
            callId: call.callId,
            reason: "an offer of an older connection",
            offerSeq,
          });
          return;
        }
        return this.onOffer(
          from,
          joinSeq,
          String(data.sdp),
          epoch === "newer" || (pair !== undefined && this.isFreshConnection(pair, verdict)),
          offerSeq,
        );
      }
      case "call.mesh.answer":
        return this.onAnswer(
          from,
          String(data.sdp),
          typeof data.answersOffer === "number" ? data.answersOffer : null,
        );
      case "call.mesh.ice":
        return this.pairs.addIce(from, JSON.parse(String(data.candidate)));
      case "call.mesh.renegotiate":
        return this.onRenegotiateRequest(from, data.kinds, data.recover === true);
    }
  }

  /**
   * Whether an offer (`sdp`, as the frame carries it) may be applied to the connection
   * this phone holds with `from`: its m-lines follow those the connection has. True when
   * there is no connection or nothing set on it yet.
   */
  private offerFits(webrtc: WebRTCManager, from: string, sdp: string): boolean {
    const held = webrtc.getPeerConnection(from)?.remoteDescription?.sdp;
    if (typeof held !== "string" || held.length === 0) return true;
    let next: unknown;
    try {
      next = (JSON.parse(sdp) as { sdp?: unknown }).sdp;
    } catch {
      return true;
    }
    return typeof next !== "string" || mLinesFollow(held, next);
  }

  /** `seq` judged against the last offer applied from `from` under the same join. */
  private judgeOfferFrom(from: string, joinSeq: number, seq: number): OfferVerdict {
    const last = this.lastOffer.get(from);
    return judgeOffer(last && last.joinSeq === joinSeq ? last : null, seq);
  }

  /**
   * Whether an offer under the join this pair runs on comes from a NEW connection of the
   * party's (a repair), so it opens a fresh connection here rather than renegotiating the
   * old one. Only on a frame admitted from the party's joined device (`MeshSignaling`):
   * the new connection ends at the same device.
   *   - its number names a newer connection of theirs than the last offer applied;
   *   - none of theirs applied yet, this side offers, and the pair has connected: an
   *     answerer never offers on a pair that connected (it asks), so this offer is of a
   *     new connection.
   * MUTATION: applied to the old connection — a repair never sets up.
   */
  private isFreshConnection(pair: Pair, verdict: OfferVerdict): boolean {
    if (verdict === "fresh") {
      logger.info("call.mesh.fresh_offer", { why: "connection" });
      return true;
    }
    if (verdict === "first" && pair.role === "offerer" && pair.connectedOnce) {
      logger.info("call.mesh.fresh_offer", { why: "answerer_offered" });
      return true;
    }
    return false;
  }

  /** Removes a "Didn't answer" tile once it was shown for NO_ANSWER_SHOWN_MS. */
  private scheduleNoAnswerRemoval(callId: string, userId: string): void {
    const timer = setTimeout(() => {
      this.noAnswerTimers.delete(timer);
      const call = this.current();
      if (!call || call.callId !== callId) return;
      const p = call.participants.get(userId);
      // Added again meanwhile: the new ring owns the tile.
      if (!p || !isDepartingTile(p.meshStatus)) return;
      call.participants.delete(userId);
      // Told, as every change of the call's people is: the screen draws a
      // snapshot of them taken at each emit (`meshTiles`), and a removal said to
      // nobody left the tile in the grid for good.
      this.host.emit("call:participant_left", { call, userId });
      this.publishState();
    }, NO_ANSWER_SHOWN_MS);
    this.noAnswerTimers.add(timer);
  }

  /** The call is over here: every pair goes. WebRTCManager.cleanup closes the rest. */
  end(): void {
    for (const t of this.noAnswerTimers) clearTimeout(t);
    this.noAnswerTimers.clear();
    this.nextConn.clear();
    this.lastOffer.clear();
    this.negotiation.clear();
    this.remoteStreams.clear();
    this.media.detach();
    this.pairs.closeAll();
    this.call = null;
  }

  private async onOffer(
    from: string,
    joinSeq: number,
    sdp: string,
    freshByNumber: boolean,
    offerSeq: number | null,
  ): Promise<void> {
    const webrtc = this.host.getWebRTCManager();
    if (!webrtc) return;
    if (this.droppedFor(from, "offer_in")) return;
    let fresh = freshByNumber;
    if (!fresh && !this.offerFits(webrtc, from, sdp)) {
      // The backstop: an offer whose m-lines do not follow the connection's is another
      // connection's, whatever its number said. The platform refuses it on this one.
      // MUTATION: applied — "the order of m-lines in subsequent offer doesn't match".
      logger.info("call.mesh.fresh_offer", { why: "m_lines" });
      fresh = true;
    }
    if (fresh) {
      // A first offer, or one under a newer join of theirs: a new connection.
      await this.pairs.open(from, "answerer", joinSeq);
      await this.applyBudget();
    }
    const pair = this.pairs.get(from);
    if (!pair) return;
    if (offerSeq !== null) this.lastOffer.set(from, { ...offerPlace(offerSeq), joinSeq });
    // This side's own offer is out: the two offers collided. Perfect
    // negotiation decides, by the pair's fixed roles: the polite side (the
    // answerer) rolls its offer back and answers theirs; the impolite side
    // ignores theirs, and the polite side will answer its own.
    const collided = webrtc.getPeerConnection(from)?.signalingState === "have-local-offer";
    const answer = await webrtc.handleRemoteOffer(from, JSON.parse(sdp));
    if (!answer) {
      logger.info("call.mesh.colliding_offer_ignored", {
        callId: this.call?.callId ?? null,
        offerSeq,
        outstanding: pair.outstandingOffer,
      });
      return;
    }
    const restartAgain = collided && pair.outstandingRestart;
    if (collided) {
      logger.info("call.mesh.own_offer_rolled_back", {
        callId: this.call?.callId ?? null,
        rolledBack: pair.outstandingOffer,
        restart: pair.outstandingRestart,
      });
      pair.outstandingOffer = null;
      pair.outstandingRestart = false;
    }
    pair.recoveries = 0;
    await this.pairs.flushIce(from);
    await this.sendPairFrame(from, "call.mesh.answer", {
      sdp: wire(answer),
      // The offer this answer is for. An offer without a number (a build
      // before them) is answered without one, as before.
      ...(offerSeq !== null ? { answersOffer: offerSeq } : {}),
    });
    this.publishState();
    // The ICE restart the collision took back is still owed while the pair is
    // down: armed again, it runs on this lane after the delay.
    if (restartAgain && pair.state !== "connected") this.pairs.restart(pair);
  }

  /**
   * An answer is applied only to the offer it answers. One that names an
   * older offer of this side's (replaced by a restart or a recovery, or rolled
   * back) is dropped by name: applied to the newer offer it would be refused
   * ("the order of m-lines in answer doesn't match order in offer") or worse,
   * accepted for the wrong media. An answer without a number (a build before
   * them) is applied while an offer is out, as before.
   */
  private async onAnswer(from: string, sdp: string, answersOffer: number | null): Promise<void> {
    const webrtc = this.host.getWebRTCManager();
    const pair = this.pairs.get(from);
    if (!webrtc || !pair) return;
    if (answersOffer !== null && answersOffer !== pair.outstandingOffer) {
      logger.info("call.mesh.answer_for_another_offer", {
        callId: this.call?.callId ?? null,
        answersOffer,
        outstanding: pair.outstandingOffer,
      });
      return;
    }
    if (!(await webrtc.handleRemoteAnswer(from, JSON.parse(sdp)))) return;
    pair.outstandingOffer = null;
    pair.outstandingRestart = false;
    pair.recoveries = 0;
    await this.pairs.flushIce(from);
    await this.offerOwed(from);
  }

  /** Only the offerer of a pair offers once it is set up; the answerer asks. */
  private async onRenegotiateRequest(
    from: string,
    kinds: unknown,
    recover: boolean,
  ): Promise<void> {
    const webrtc = this.host.getWebRTCManager();
    const pair = this.pairs.get(from);
    if (webrtc && !pair && recover) {
      // A repair's ask with no pair here: the later joiner of the two offers afresh; the
      // earlier one has nothing to offer (the ask is the other side's turn).
      // MUTATION: returned as before — a pair lost on both sides is never made again.
      const theirs = this.meshSignaling()?.party(from)?.joinSeq ?? null;
      if (theirs !== null && this.selfJoinSeq > theirs) await this.offerTo(from, theirs);
      return;
    }
    if (!webrtc || pair?.role !== "offerer") return;
    const wanted = (Array.isArray(kinds) ? kinds : []).filter(
      (k: unknown): k is "audio" | "video" => k === "audio" || k === "video",
    );
    if (recover) {
      // The answerer took back an exchange that failed on its side and asks
      // for a fresh offer: whatever this side has out is taken back too (its
      // answer will never come), and the fresh offer lets them send `wanted`.
      webrtc.ensureReceiving(from, wanted);
      await this.offerAfresh(pair);
      return;
    }
    if (webrtc.ensureReceiving(from, wanted)) return; // negotiationneeded offers
    // This side's own offer is still out (a first offer the answerer has not
    // answered yet): a new offer now would replace it, and the answer on its way
    // would meet an offer it was not made for — "the order of m-lines in answer
    // doesn't match order in offer", the pair never set up (the answerer asked as soon as it had answered, the request overtook its
    // answer). The request is owed, and made once that answer is in.
    if (webrtc.getPeerConnection(from)?.signalingState !== "stable") {
      pair.renegotiateOwed = true;
      logger.info("call.mesh.renegotiate_deferred", { callId: this.call?.callId ?? null });
      return;
    }
    await this.sendOffer(pair, await this.renegotiateOffer(from), false);
  }

  /** The offer a renegotiation request was owed while this side's offer was out. */
  private async offerOwed(peerId: string): Promise<void> {
    const pair = this.pairs.get(peerId);
    const webrtc = this.host.getWebRTCManager();
    if (!pair?.renegotiateOwed || !webrtc) return;
    if (webrtc.getPeerConnection(peerId)?.signalingState !== "stable") return;
    pair.renegotiateOwed = false;
    await this.sendOffer(pair, await this.renegotiateOffer(peerId), false);
  }

  /** This side's ICE restart of a pair, on its lane (MeshPairs' `restartDue`). */
  private async sendRestart(userId: string): Promise<void> {
    const webrtc = this.host.getWebRTCManager();
    const pair = this.pairs.get(userId);
    if (!webrtc || !pair || !this.current()) return;
    if (this.droppedFor(userId, "ice_restart")) return;
    const offer = await webrtc.attemptIceRestart(userId);
    if (!offer) {
      logger.warn("call.mesh.ice_restart_not_possible", {});
      return;
    }
    await this.sendOffer(pair, offer, true);
  }

  /**
   * A step of the pair failed: said by name with the signaling state it left,
   * and the pair's recovery queued behind it on the lane — never left half
   * negotiated. Past the bound the pair is given up as one that never
   * connected (`onPairLost`); the call goes on.
   */
  private onStepFailed(peerId: string, step: string, error: unknown): void {
    const pc = this.host.getWebRTCManager()?.getPeerConnection(peerId);
    const pair = this.pairs.get(peerId);
    logger.warn("call.mesh.negotiation_step_failed", {
      callId: this.call?.callId ?? null,
      step,
      signalingState: pc?.signalingState ?? null,
      stalled: error instanceof MeshNegotiationStalledError,
      recoveries: pair?.recoveries ?? null,
      error: String(error),
    });
    if (!pair || !this.current()) return;
    if (pair.recoveries >= MESH_NEGOTIATION_MAX_RECOVERIES) {
      logger.warn("call.mesh.negotiation_gave_up", { callId: this.call?.callId ?? null, step });
      this.onPairLost(peerId, "negotiation_failed");
      return;
    }
    pair.recoveries += 1;
    void this.negotiation.run(peerId, "recover", () => this.recover(pair));
  }

  /**
   * The pair starts its negotiation again from rest. Whose turn it is to offer
   * is the pair's: the offerer takes back what it has out and offers afresh;
   * the answerer takes back what it was answering and asks the offerer for a
   * fresh offer (`recover: true`). ICE restarts only if the connection failed.
   */
  private async recover(pair: Pair): Promise<void> {
    const webrtc = this.host.getWebRTCManager();
    if (!webrtc || this.pairs.get(pair.userId) !== pair || !this.current()) {
      logger.info("call.mesh.recovery_superseded", { callId: this.call?.callId ?? null });
      return;
    }
    if (this.droppedFor(pair.userId, "recover")) return;
    if (pair.role === "offerer") {
      await this.offerAfresh(pair);
      return;
    }
    await this.toRest(pair);
    await this.sendPairFrame(pair.userId, "call.mesh.renegotiate", {
      kinds: webrtc.sendingKinds(pair.userId),
      recover: true,
    });
  }

  /** Take back the exchange the pair is in, if any: it is at rest after. */
  private async toRest(pair: Pair): Promise<void> {
    const webrtc = this.host.getWebRTCManager();
    const pc = webrtc?.getPeerConnection(pair.userId);
    if (!webrtc || !pc || pc.signalingState === "stable") return;
    await webrtc.rollbackNegotiation(pair.userId);
    pair.outstandingOffer = null;
    pair.outstandingRestart = false;
  }

  /** The offerer's fresh offer, from rest; an ICE restart only if the connection failed. */
  private async offerAfresh(pair: Pair): Promise<void> {
    await this.toRest(pair);
    const pc = this.host.getWebRTCManager()?.getPeerConnection(pair.userId);
    const iceRestart = pc?.connectionState === "failed";
    await this.sendOffer(
      pair,
      await this.renegotiateOffer(pair.userId, { iceRestart }),
      iceRestart,
    );
  }

  private wire(webrtc: WebRTCManager): void {
    this.media.attach(webrtc, () => this.pairs.all().map(p => p.userId));
  }

  /** A party's stream: on its tile, and a live video track proves its camera on. */
  /**
   * A party's stream (a first track, or a track added to it): on its tile, and
   * a live video track proves its camera on. The change is TOLD
   * (`call:participant_joined`), as every change of the call's people is: the
   * screen draws a snapshot of them taken at each such emit (`meshTiles`), and a
   * stream that arrived after the last one — the media landing once the pair
   * was already "connected" — left the tile drawn as camera off until some
   * other change re-read it. Kept per party as well, for a
   * tile not made yet (MeshScreen's `streamOf`).
   */
  private onRemoteStream(peerId: string, stream: MediaStream): void {
    this.remoteStreams.set(peerId, stream);
    const call = this.current();
    const participant = call?.participants.get(peerId);
    if (participant) {
      participant.videoStream = stream;
      if (stream.getVideoTracks().length > 0) participant.isVideoEnabled = true;
    }
    this.host.emit("call:remote_stream", { userId: peerId, stream });
    if (call && participant) this.host.emit("call:participant_joined", { call, participant });
  }

  private async onNegotiationNeeded(peerId: string): Promise<void> {
    const webrtc = this.host.getWebRTCManager();
    const pair = this.pairs.get(peerId);
    const pc = webrtc?.getPeerConnection(peerId);
    if (!webrtc || !pair || !pc?.remoteDescription || pc.signalingState !== "stable") return;
    if (pair.role === "answerer") {
      await this.sendPairFrame(peerId, "call.mesh.renegotiate", {
        kinds: webrtc.sendingKinds(peerId),
      });
      return;
    }
    await this.sendOffer(pair, await this.renegotiateOffer(peerId), false);
  }

  private async sendPairFrame(
    to: string,
    type: string,
    fields: Record<string, unknown>,
  ): Promise<void> {
    const call = this.current();
    const mesh = this.meshSignaling();
    if (!call || !mesh) return;
    await mesh.send(to, {
      type,
      callId: call.callId,
      senderId: this.host.getUserId(),
      joinSeq: this.selfJoinSeq,
      ...fields,
    });
  }

  private onPairChanged(userId: string): void {
    const pair = this.pairs.get(userId);
    if (pair) this.setStatus(userId, pair.state);
    this.publishState();
  }

  /**
   * A pair gave up. It is closed here and shown as reconnecting until the
   * server decides the party's partyhood (a silent device is reaped): one pair
   * never ends the call.
   */
  private onPairLost(userId: string, why: string): void {
    logger.warn("call.mesh.pair_lost", { callId: this.call?.callId ?? null, why });
    this.pairs.close(userId);
    this.remoteStreams.delete(userId);
    if (this.droppedFor(userId, "pair_lost")) {
      void this.applyBudget();
      this.publishState();
      return;
    }
    this.setStatus(userId, "reconnecting");
    void this.applyBudget();
    this.publishState();
  }

  private setStatus(userId: string, status: MeshPartyStatus): void {
    this.screen.setStatus(userId, status);
  }

  private publishState(): void {
    this.screen.publish(this.pairs.all().map(p => p.state));
  }

  private applyBudget(): Promise<void> {
    return this.applyBudgetFor(this.pairs.count());
  }

  /** Down to no pair (everyone else still ringing), the budget of one stays. */
  private async applyBudgetFor(pairs: number): Promise<void> {
    const webrtc = this.host.getWebRTCManager();
    if (!webrtc) return;
    await webrtc.applySendBudget(meshSendBudget(Math.max(1, pairs)));
  }

  private meshSignaling(): MeshSignaling | null {
    const call = this.current();
    return call ? (this.host.getSignaling()?.meshOf(call.callId) ?? null) : null;
  }
}

/** An SDP as it travels in a frame. */
function wire(desc: RTCSessionDescriptionInit): string {
  return serializeSdpForWire(desc as { type: string; sdp: string });
}
