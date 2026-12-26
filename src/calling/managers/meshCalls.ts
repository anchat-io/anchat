/**
 * The group call on this phone, between CallManager and the server (anonymous seats): Add (the escalation of a 1:1 call, or an add to
 * a group call) with its veto round, the ring, the join, the decline, the
 * leave, the heartbeat and the re-bind. The pairs are MeshCallHandler's; an
 * added person's ring is MeshRing's.
 *
 * THE SERVER'S CALL NAMES NOBODY. It holds seats — an id, the hash of a secret,
 * the cap that joined it — and answers every seat op with the whole call. Whose
 * each seat is, is the roster the parties seal among themselves
 * (`group.roster`): the adder writes it, sends it to the parties before it
 * rings and hands it in every ring and to the origin peer with its seat. A party
 * sends its own at every beat whose state shows a seat its roster does not name,
 * and answers a roster that lacks a seat it can name, to its sender alone. Every
 * device judges each seat it is given (`admitSeats`). The roster only grows; on
 * the wire it carries the people in the call now, one seat each. Every seat op
 * goes on the call's cap (`GroupCallSeats`), never on the account's own socket.
 *
 * THE ESCALATION. The adder asks the 1:1 peer's veto, creates the call
 * (its seat joined, the peer's and the invitees' ringing), hands the peer its
 * seat over the 1:1 call, and waits for the peer's seat to be joined: only
 * then do both phones take the 1:1 connection over as the group call's first
 * pair (`adoptFromDirect`: nothing is closed, the media never stops) and only
 * then are the invitees rung. The 1:1 call stays the 1:1 call until both
 * origin seats are joined: a peer that does not join in time leaves the adder
 * where it was, its group call left and nobody rung (`EscalationLapsedError`).
 * Two parties adding at once: the second create is told the first's call
 * (`origin_call_escalated`), takes the seat the first handed it, and adds to
 * that call.
 *
 * The heartbeat (15 s) is how this phone learns the call: every answer is the
 * call's state, reconciled with what it holds (`reconcileMesh`). Its own seat
 * gone SILENT (its beats did not reach the server) is taken again with its
 * secret (a re-bind); so is a seat whose cap cannot be presented any
 * more, on a fresh cap. A party that hangs up tells each joined party
 * (`group.leave`) first, then leaves its seat. A party that said it left under a
 * join is out on every phone while its seat shows that join (`saidLeft`); the
 * server's answer decides everything else. With only two joined the call behaves
 * as a 1:1 call: either one leaving ends it for everyone (the server's end rule).
 * A leave that did not reach the server is owed, and tried again when the app is
 * active or the network is back.
 *
 * The call's history is this device's own: `GroupCallRepository`, written
 * from the roster and the states.
 */

import { logger } from "@/infrastructure/logger";
import { settleCallDecline } from "@/calling/native/callDeclineLedger";
import { RpcError } from "@/infrastructure/sync/types";
import type { GroupRosterSeat } from "@/data/crypto/v2/callEvent";
import { DoorSocketError } from "@/infrastructure/delivery/DoorSocketPool";
import { NoCallCapError } from "@/calling/delivery/CallCapPool";
import {
  GROUP_CALL_REASONS,
  GROUP_CALL_REFUSALS,
  GROUP_CALL_REBIND_MS,
  escalatedTo,
  isRefusal,
  seatOf,
  stateOfRefusal,
  type GroupCallState,
  type LeftReason,
} from "@/calling/mesh/groupCallWire";
import {
  drawSeat,
  newGroupCallId,
  type DrawnSeat,
  type GroupCallSeats,
  type HeldSeat,
} from "@/calling/mesh/groupCallSeats";
import {
  AddNeedsPaidTierError,
  CallAddRefusedError,
  VetoRound,
  adderMayAdd,
  answerVetoAsk,
  newAskId,
  type AddJudge,
  type VetoAsk,
  type VetoLedger,
} from "@/calling/mesh/addVeto";
import { EscalationLapsedError, type AddAnswer } from "@/calling/mesh/addPicker";
import {
  noteMeshDecline,
  onMeshDecline,
  settleMeshDecline,
  takeMeshDecline,
} from "@/calling/mesh/meshDeclines";
import {
  isNewer,
  reconcileMesh,
  type MeshAction,
  type RosterEntry,
} from "@/calling/mesh/meshReconcile";
import type { MeshParty, MeshSignaling } from "@/calling/mesh/MeshSignaling";
import { endAnsweredMarks } from "@/calling/mesh/answeredMarks";
import type { LocalCallView } from "@/data/repositories/GroupCallRepository";
import { MESH_MAX_PEER_CONNECTIONS } from "@/calling/media/meshVideoBudget";
import { MeshCallHandler, type DirectRelease, type MeshHost } from "./handlers/MeshCallHandler";
import { MeshRing, type RingPerson, type RingSeat } from "./meshRing";
import type { GroupCallEvent, GroupCallRing } from "./CallSignaling";
import { STALE_INVITE_MS } from "./constants";
import { newAddTiming, newRingTiming, stopwatch, type AddTiming } from "./callTiming";
import {
  CallEndReason,
  CallState,
  CallType,
  isDepartingTile,
  nativeCallIdOf,
  type Call,
  type CallInvitePayload,
} from "../types/CallTypes";
import { awaitSystemLine, beginSystemLine } from "../systemLine";

/** What a group call needs of the infra: the seat ops, the judge, the ledger, the history. */
export interface GroupCallKit {
  seats: Pick<
    GroupCallSeats,
    "create" | "add" | "join" | "decline" | "leave" | "heartbeat" | "joinOnFreshCap" | "remove"
  >;
  judge: AddJudge;
  vetoLedger: VetoLedger;
  history: {
    record(view: LocalCallView): Promise<void>;
    endOwnPart(callId: string, reason: LeftReason): Promise<void>;
    forget(callId: string): Promise<void>;
  };
  /** This account's active contacts (the Add picker's candidates). */
  contacts(): Promise<string[]>;
  /**
   * Ask the mailbox for what came: a ring a decline or an answer waits for opens at it.
   * Settles once a pull that started at or after this call has finished (a pull already
   * running runs once more, `MailboxPuller.pull`); rejects when that pull failed.
   */
  pull(): Promise<void>;
  now(): number;
}

/** What MeshCalls needs of CallManager beyond the mesh handler's and the ring's. */
export interface MeshCallsHost extends MeshHost, RingSeat {
  groupCalls(): GroupCallKit;
  direct(): DirectRelease;
  endCallInternal(reason: CallEndReason, opts?: { fromServer?: boolean }): Promise<void>;
  clearRingTimeout(): void;
  /** A ring this device refused or could not seat: the native surface stops it. */
  nativeRingEnded(callId: string): void;
  /**
   * A tick every `intervalMs` that keeps running in picture-in-picture and in
   * the background (`startCallTick`: JS timers stop on a paused Android
   * Activity). The answer stops it.
   */
  startCallTick(intervalMs: number, onTick: () => void): () => void;
}

/** A call holds 4 people: this phone and three others. */
const MAX_PARTIES = MESH_MAX_PEER_CONNECTIONS + 1;
/** Every party heartbeats this often: the server leaves a seat silent for 90 s. */
export const HEARTBEAT_MS = 15_000;
/** The server's silence window (GroupCallSilentSeconds): a seat quiet this long goes SILENT. */
export const SERVER_SILENCE_MS = 90_000;
/** How long an escalation waits for the 1:1 peer's seat to be joined. */
export const ESCALATION_JOIN_WAIT_MS = 10_000;
/** The server's reaper period: a seat past the silence window is out within this much more. */
export const SERVER_REAP_MS = 30_000;
/**
 * The beats each kind of a call's wakes (`group.leave`, `group.changed`) may ask for in an
 * hour: 240 ticks and 2 × 60 wakes stay well under a cap's 600 ops an hour, so a party
 * flooding wakes cannot spend this phone's seat-op budget and make its seat go SILENT.
 */
export const WAKE_BEATS_PER_HOUR = 60;
/**
 * Answered beats after a party said "I left" by which the server shows its seat LEFT (an
 * honest leave reaches it with the frame) or SILENT. A seat still joined under that join is
 * someone still in the call: drawn with no name, never paired.
 */
export const SAID_LEFT_BEATS = 2;
/** At most this many pair repairs per (person, join): then the server's silence rule decides. */
export const MAX_PAIR_REPAIRS = 2;
/** How often the adder reads the call while it waits for the peer's seat. */
export const ESCALATION_POLL_MS = 1_000;

/**
 * An answer to a ring whose sealed deposit never opened here: the pull the answer asked for
 * settled, every ring it opened was judged, and none was this one's seat. A fact, not a
 * timeout (the rule: "A step that holds something must be bounded by a fact").
 */
export class RingNeverOpenedError extends Error {
  constructor(readonly why: "pulled_without_it" | "pull_failed") {
    super(`[MeshCalls] the ring's seat never opened here (${why})`);
    this.name = "RingNeverOpenedError";
  }
}

/** Why Add cannot be tapped now, or null when it can. */
export type AddBlocked = "not_in_call" | "full" | null;

/** The group call this device holds a seat in. */
interface Session {
  callId: string;
  media: "AUDIO" | "VIDEO";
  seat: HeldSeat;
  joinSeq: number;
  /** Whose each seat is (seat id → person), as this phone holds it. */
  roster: Map<string, RosterEntry>;
  /** The newest state applied. */
  last: GroupCallState | null;
  /** The seat this phone shows for each person (`reconcileMesh`): the one they are on now. */
  showing: Map<string, string>;
  /** Beats in a row whose state showed a live seat this phone's roster cannot name. */
  unnamedBeats: number;
  /**
   * The joined parties with no pair here, by person: under which join, for how many beats
   * in a row, and how many repairs that join has had (`repairPairs`).
   */
  unpaired: Map<string, { joinSeq: number; beats: number; attempts: number }>;
  /**
   * The parties that said they left (`group.leave`), under the join they said it of; `beats`:
   * answered beats that were sent after the word was heard.
   */
  saidLeft: Map<string, { joinSeq: number; beats: number }>;
  /**
   * The seats this phone's rosters carried to each party since the call's version last
   * moved: an answer goes only with a seat not sent to that party yet, so two phones whose
   * rosters stay apart (each refused someone) never answer each other for ever.
   */
  rosterSent: Map<string, Set<string>>;
  /** The people the host removed from this call: only the host may bring them back. */
  removedPeople: Set<string>;
  /**
   * When each wake of the last hour asked for a beat, by kind (`WAKE_BEATS_PER_HOUR` each): a
   * flood of one kind never spends the other's.
   */
  wakes: { leave: number[]; changed: number[] };
  /**
   * The seats out of this phone's call, and why: the device on them was removed from its
   * roster, or this phone refused the person a roster named on it (`admitSeats`). Never
   * reconciled, never paired with, never on a roster this phone sends, whatever the server
   * says of them.
   */
  out: Map<string, SeatOut>;
  /** For the history: the DM the entry hangs on, when its part began, who rang this device. */
  conversationId: string | null;
  startedAtIso: string;
  addedBy: string | null;
  /** The 1:1 call it grew from (an origin party's), for the veto asks. */
  originCallId: string | null;
}

/** Why a seat is out of this phone's call. */
export type SeatOut = "device_removed" | "refused" | "removed";

/** A ring this device opened and holds, not answered yet. */
interface HeldRing {
  callId: string;
  seat: HeldSeat;
  from: string;
  conversationId: string;
  media: "AUDIO" | "VIDEO";
  startedAtMs: number;
  roster: GroupRosterSeat[];
}

const wireAsk = (a: VetoAsk) => ({
  ask_id: a.askId,
  origin_call_id: a.originCallId,
  invitees: a.invitees,
  adder_tier_cert: a.adderTierCert,
});

/** Why this phone does not take a person as a party, or null when it does. */
type SeatVerdict = "not_contact" | "blocked" | null;

/** The calls whose judgements are kept at once (the live one, and rings around it). */
const MAX_JUDGED_CALLS = 8;

export class MeshCalls {
  readonly handler: MeshCallHandler;
  private readonly ring: MeshRing;
  private readonly veto = new VetoRound();
  private heartbeat: {
    callId: string;
    stop: () => void;
    /** When the last beat the server answered left (or the beating started). */
    lastOkAt: number;
    lastOkFrom: "beat" | "start";
    rebinding: boolean;
  } | null = null;
  private session: Session | null = null;
  /** Milliseconds of history writes done, all told (`call.mesh.add_timing`). */
  private recordedMs = 0;
  /**
   * Each person's judgement (`seatAcceptable`) per call, made once: the ring's judgement is the
   * join's, and a join or a roster judges from here, never from the database on the way to
   * media. A block made mid-call replaces it (`noteBlocked`), as does nothing else.
   */
  private readonly verdicts = new Map<string, Map<string, SeatVerdict>>();
  /** Rings opened here, by call, not answered yet. */
  private readonly rings = new Map<string, HeldRing>();
  /** Answers waiting for a ring's sealed deposit to open (a ring seated from its push). */
  private readonly ringWaiters = new Map<string, Set<(ring: HeldRing) => void>>();
  /** Rings being opened and judged (`onRing`), by call: an answer waits for them too. */
  private readonly opening = new Map<string, Set<Promise<void>>>();
  /** Escalations lost to the peer's, waiting for the seat the winner hands over (by 1:1 call). */
  private readonly originWaiters = new Map<
    string,
    (seat: { from: string; body: Record<string, unknown> }) => void
  >();
  /**
   * Leaves that did not reach the server, by call: the seat, and until when one is worth
   * sending (past the silence window and a reaper period, the seat is out anyway).
   */
  private readonly owedLeaves = new Map<string, { seatId: string; until: number }>();
  /** The session's turn (`inTurn`): states, rosters and removals, one at a time. */
  private turn: Promise<unknown> = Promise.resolve();
  /**
   * Each call's history writes, by call id: one chain, so the rows land in the order the
   * states and rings came, and nothing on the way to a ring or a reconcile waits for them.
   */
  private readonly historyLanes = new Map<string, Promise<void>>();
  /**
   * The escalations waiting for their origin peer's join, by group call id: whom the 1:1 call
   * is with, and how its wait is woken (`onPeerJoinedHint`) — or that a hint came while the call
   * was being read, so the next read goes at once.
   */
  private readonly joinWaits = new Map<
    string,
    { originCallId: string; peer: string; hinted: boolean; wake: (() => void) | null }
  >();
  /** A refresh of the call's state already on its way (an unannounced join's). */
  private refreshing: Promise<void> | null = null;

  constructor(private readonly host: MeshCallsHost) {
    this.handler = new MeshCallHandler(host);
    this.ring = new MeshRing(host);
    // A ring declined on the native surface while this device holds it opened (and did
    // not seat it: busy). For the life of the manager, as its signaling's listeners.
    onMeshDecline(d => {
      const ring = this.rings.get(d.callId);
      if (!ring || ring.seat.seatId !== d.seatId) return;
      if (!takeMeshDecline(d.callId, d.seatId, this.host.getUserId())) return;
      void this.declineHeldRing(ring);
    });
  }

  /** Add is offered on a live 1:1 or group call with fewer than 4 joined and rung. */
  addBlocked(call: Call | null): AddBlocked {
    if (!call || call.isGroupCall || call.state !== CallState.CONNECTED) return "not_in_call";
    const others = [...call.participants.values()].filter(
      p => p.userId !== this.host.getUserId() && !isDepartingTile(p.meshStatus),
    );
    return others.length + 1 >= MAX_PARTIES ? "full" : null;
  }

  /**
   * Whom this account may add: its active contacts that handed it a ring key, with
   * no block either way, not in the call. This phone's own list: no server call.
   */
  async addable(call: Call): Promise<string[]> {
    const { judge, contacts } = this.host.groupCalls();
    const self = this.host.getUserId();
    const out: string[] = [];
    const session = this.sessionOf(call);
    const isHost = !!session && session.last?.hostSeatId === session.seat.seatId;
    for (const userId of await contacts()) {
      if (userId === self || call.participants.has(userId)) continue;
      // Someone the host removed is offered to the host alone.
      if (session?.removedPeople.has(userId) && !isHost) continue;
      if ((await judge.hasRingKey(userId)) && !(await judge.blockedEitherWay(userId))) {
        out.push(userId);
      }
    }
    return out;
  }

  /**
   * Ring `invitees` into the call: the escalation of a 1:1 call, or an add to a
   * group call — each after the veto round. `CALL_ADD_REFUSED` (one opaque name)
   * when this device's own check or any party says no.
   */
  async add(call: Call, invitees: readonly string[]): Promise<AddAnswer> {
    const kit = this.host.groupCalls();
    const self = this.host.getUserId();
    if (invitees.length === 0 || invitees.includes(self)) throw new CallAddRefusedError();
    const mine = await adderMayAdd(invitees, kit.judge);
    if (!mine.ok) {
      throw mine.why === "unpaid" ? new AddNeedsPaidTierError() : new CallAddRefusedError();
    }
    // This phone may add them: their doors are read now, beside the veto round and the seats,
    // not after them. Never before the check: a person this phone may not add gets no door read.
    // MUTATION: started before `adderMayAdd` — a refused add still reads the person's door.
    this.host.getSignaling()?.warmMeshLinks(call.callId, invitees);
    // This device's own check judged each invitee as a seat is judged: their seats are
    // admitted from it, not read again on the way to the ring.
    const judged = this.verdictsOf(call.callId);
    for (const u of invitees) if (!judged.has(u)) judged.set(u, null);
    // Where the add's time goes, logged once whatever its end. Counts and times only.
    const timing = newAddTiming();
    const watch = stopwatch();
    const recordedBefore = this.recordedMs;
    let ok = false;
    try {
      const answer = call.mesh
        ? await this.addTo(call, invitees, mine.cert, timing)
        : await this.escalate(call, invitees, mine.cert, timing);
      ok = true;
      return answer;
    } catch (err) {
      // An escalation refused or lapsed: the doors read for it are no group call's.
      // MUTATION: kept — they wait for a hand-over that never comes, until the 1:1 call ends.
      if (!call.mesh) this.host.getSignaling()?.forgetWarmedForAdd(call.callId);
      throw err;
    } finally {
      timing.record_ms = this.recordedMs - recordedBefore;
      logger.info("call.mesh.add_timing", {
        ok,
        escalation: !call.mesh,
        ...timing,
        total_ms: watch.total(),
      });
    }
  }

  // ── The escalation ────────────────────────────────────────────────────────

  private async escalate(
    origin: Call,
    invitees: readonly string[],
    cert: string,
    timing: AddTiming,
  ): Promise<AddAnswer> {
    const signaling = this.requireSignaling();
    const kit = this.host.groupCalls();
    const peer = origin.direction === "OUTGOING" ? origin.calleeId : origin.callerId;
    if (!peer || invitees.includes(peer)) throw new CallAddRefusedError();
    // A 1:1 peer this phone would refuse as a party (a block made mid-call, no contact any
    // more) is no group call's first pair: nothing is created.
    // Judged before the veto ask: the ask names the invitees, and a peer this phone would
    // refuse learns none of them. A local read, kept once per call (`verdicts`).
    // MUTATION: judged beside the ask — a refused peer is told whom this phone adds.
    if ((await this.seatAcceptable(peer, origin.callId)) !== null) throw new CallAddRefusedError();
    const peerDevice = signaling.boundDeviceOf(origin.callId);
    if (!peerDevice) throw new Error("[MeshCalls] the 1:1 call is bound to no device of the peer");
    // 1. The peer's veto, over the 1:1 call.
    const ask: VetoAsk = {
      askId: newAskId(),
      originCallId: origin.callId,
      invitees: [...invitees],
      adderTierCert: cert,
    };
    const watch = stopwatch();
    await this.veto.ask(ask, [peer], (_p, a) =>
      signaling.sendOriginGroupEvent(origin.callId, "group.veto-ask", wireAsk(a)),
    );
    timing.veto_ms = watch.lap();
    if (!this.host.isLive(origin)) throw new Error("[MeshCalls] the call ended during the add");
    // 2. The call, this device's seat joined and the peer's ringing. The invitees' seats are
    // added only when they are rung (step 5): a seat's 30 s ring window starts at
    // its creation, and the peer's join can take up to ESCALATION_JOIN_WAIT_MS. MUTATION: the
    // invitees' seats in the create — they ring for as little as 20 s before the reaper's MISSED.
    const callId = newGroupCallId();
    // The peer and the invitees were judged for this call just now (on the 1:1 call's
    // judgements): the escalation's roster is admitted from them.
    for (const [u, v] of this.verdictsOf(origin.callId)) this.verdictsOf(callId).set(u, v);
    const mine = drawSeat();
    const peerSeat = drawSeat();
    const inviteeSeats = invitees.map(userId => ({ userId, seat: drawSeat() }));
    const self = this.host.getUserId();
    const roster: GroupRosterSeat[] = [
      { seat_id: mine.seatId, user_id: self, device_id: await signaling.selfDeviceId() },
      { seat_id: peerSeat.seatId, user_id: peer, device_id: peerDevice },
    ];
    const media = origin.callType === "VIDEO" ? "VIDEO" : "AUDIO";
    watch.lap();
    try {
      // The call as the create left it is read again below (the peer's seat).
      // The host is the person who placed the 1:1 call: the only one who may remove someone.
      await kit.seats.create({
        callId,
        originCallId: origin.callId,
        media,
        mine,
        seats: [peerSeat],
        hostSeatId: origin.direction === "OUTGOING" ? mine.seatId : peerSeat.seatId,
      });
    } catch (err) {
      const winner = escalatedTo(err);
      if (!winner) throw err;
      logger.info("call.mesh.escalation_lost_to_peer", {});
      return this.addThroughWinner(origin, winner, invitees, cert, timing);
    }
    timing.create_ms = watch.lap();
    // 3. The peer's seat, over the 1:1 call; then wait for it to be joined.
    await signaling.sendOriginGroupEvent(origin.callId, "group.seat", {
      call_id: callId,
      seat_id: peerSeat.seatId,
      seat_secret: peerSeat.secret,
      media,
      started_at_ms: origin.startedAt,
      origin_call_id: origin.callId,
      r_hash: null,
      roster,
      adder_tier_cert: cert,
    });
    timing.seat_sent_ms = watch.lap();
    const state = await this.waitSeatJoined(
      origin,
      peer,
      callId,
      mine.seatId,
      peerSeat.seatId,
      timing,
    );
    timing.peer_joined_ms = watch.lap();
    const peerSeatNow = state ? seatOf(state, peerSeat.seatId) : null;
    const mineNow = state ? seatOf(state, mine.seatId) : null;
    if (!state || peerSeatNow?.state !== "joined" || mineNow?.state !== "joined") {
      // MUTATION: the 1:1 connection taken over before the peer joined — a peer that
      // never takes its seat is closed as a group call party that left, and the
      // two people talking lose each other.
      logger.warn("call.mesh.escalation_lapsed", {});
      await this.leaveQuietly(callId, mine.seatId);
      throw new EscalationLapsedError();
    }
    // 4. Both origin seats joined: the 1:1 connection is the group call's first pair.
    const session: Session = {
      callId,
      media,
      seat: mine,
      joinSeq: mineNow.joinSeq,
      roster: new Map(),
      last: null,
      showing: new Map(),
      unnamedBeats: 0,
      unpaired: new Map(),
      saidLeft: new Map(),
      rosterSent: new Map(),
      removedPeople: new Set(),
      wakes: { leave: [], changed: [] },
      out: new Map(),
      conversationId: origin.conversationId,
      startedAtIso: new Date(origin.startedAt).toISOString(),
      addedBy: null,
      originCallId: origin.callId,
    };
    await this.admitSeats(session, roster, "escalation");
    if (session.out.has(peerSeat.seatId)) {
      // Refused since the check above: the escalation stops here, nothing adopted.
      // MUTATION: adopted anyway — the 1:1 connection becomes a pair with someone refused.
      logger.warn("call.mesh.escalation_refused", {});
      await this.leaveQuietly(callId, mine.seatId);
      throw new CallAddRefusedError();
    }
    this.session = session;
    // Adopted with nobody rung yet: the invitees have no seats until the add below, and the
    // server's answer to it is what rings their tiles.
    const call = await this.handler.adoptFromDirect(this.host.direct(), origin, callId, [], {
      self: mineNow.joinSeq,
      peer: peerSeatNow.joinSeq,
    });
    this.startHeartbeat(call);
    await this.applyState(call, state);
    timing.adopt_ms = watch.lap();
    // 5. Only now are the invitees' seats made and rung, as an add to a live call is.
    const added = await kit.seats.add(
      callId,
      mine,
      inviteeSeats.map(i => i.seat),
    );
    timing.add_ms = watch.lap();
    await this.admitSeats(
      session,
      inviteeSeats.map(i => ({ seat_id: i.seat.seatId, user_id: i.userId, device_id: null })),
      "add",
    );
    await this.applyState(call, added);
    // The roster before the ring: every party can name the invitee's seat before its
    // ring (seconds: a door read, a handshake, a deposit per device) lets it join.
    // MUTATION: sent after the ring — a party's stale roster in the ring window and the
    // invitee's join meet a seat nobody here can name.
    void this.sendRoster(session, "forced");
    const rung = await this.ringAll(session, inviteeSeats, cert, timing);
    return { callId, rung };
  }

  /**
   * Read the call until `peerSeatId` is joined, gone, or the wait is over: the
   * server's word, never the peer's. Read every ESCALATION_POLL_MS, and at once when the peer
   * says it joined (`group.joined` over the 1:1 call): the hint only wakes the read.
   * The last state read, or null when none could be read.
   */
  private async waitSeatJoined(
    origin: Call,
    peer: string,
    callId: string,
    mySeatId: string,
    peerSeatId: string,
    timing: AddTiming,
  ): Promise<GroupCallState | null> {
    const kit = this.host.groupCalls();
    const deadline = kit.now() + ESCALATION_JOIN_WAIT_MS;
    const wait = {
      originCallId: origin.callId,
      peer,
      hinted: false,
      wake: null as (() => void) | null,
    };
    this.joinWaits.set(callId, wait);
    let last: GroupCallState | null = null;
    try {
      for (;;) {
        timing.polls++;
        wait.hinted = false;
        try {
          last = await kit.seats.heartbeat(callId, mySeatId);
        } catch (err) {
          logger.warn("call.mesh.escalation_read_failed", {
            error: err instanceof Error ? err.name : "unknown",
          });
        }
        const seat = last ? seatOf(last, peerSeatId) : null;
        if (seat && seat.state !== "ringing") return last;
        if (last?.ended || !this.host.isLive(origin) || kit.now() >= deadline) return last;
        await this.untilPollOrHint(wait);
      }
    } finally {
      if (this.joinWaits.get(callId) === wait) this.joinWaits.delete(callId);
    }
  }

  /** The next read's moment: the poll's, or the peer's hint, whichever comes first. */
  private untilPollOrHint(wait: { hinted: boolean; wake: (() => void) | null }): Promise<void> {
    // A hint that came while the call was being read: read again at once.
    if (wait.hinted) return Promise.resolve();
    return new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        wait.wake = null;
        resolve();
      }, ESCALATION_POLL_MS);
      wait.wake = () => {
        clearTimeout(timer);
        wait.wake = null;
        resolve();
      };
    });
  }

  /**
   * The origin peer says it joined its seat in the group call this phone is escalating to
   * (`group.joined`, over the 1:1 call): the wait for its join reads the call now, not at the
   * next poll. Nothing is taken on the peer's word: the server's state still decides.
   * MUTATION: ignored — the adder learns of the join only at its next poll.
   */
  private onPeerJoinedHint(evt: GroupCallEvent): void {
    const wait = this.joinWaits.get(String(evt.body.call_id));
    if (!wait || wait.peer !== evt.from || wait.originCallId !== evt.callId) return;
    if (wait.wake) wait.wake();
    else wait.hinted = true;
  }

  /**
   * The other origin party escalated the same 1:1 call first: this device takes the
   * seat the winner hands it over the 1:1 call (it may already be here) and adds to
   * that call.
   */
  private async addThroughWinner(
    origin: Call,
    winner: string,
    invitees: readonly string[],
    cert: string,
    timing: AddTiming,
  ): Promise<AddAnswer> {
    const seat = await new Promise<{ from: string; body: Record<string, unknown> } | null>(
      resolve => {
        const timer = setTimeout(() => {
          this.originWaiters.delete(origin.callId);
          resolve(null);
        }, ESCALATION_JOIN_WAIT_MS);
        this.originWaiters.set(origin.callId, s => {
          clearTimeout(timer);
          this.originWaiters.delete(origin.callId);
          resolve(s);
        });
      },
    );
    if (!seat || seat.body.call_id !== winner) throw new EscalationLapsedError();
    await this.takeOriginSeat(origin, seat.from, seat.body);
    const call = this.host.getCurrentCall();
    if (!call?.mesh || call.callId !== winner) throw new EscalationLapsedError();
    return this.addTo(call, invitees, cert, timing);
  }

  /**
   * This device's seat in the group call the 1:1 call grows into, handed over by
   * the other party (the adder): joined on a cap of this device's own; once both
   * origin seats are joined, the 1:1 connection becomes the group call's first
   * pair. A seat that cannot be joined leaves this device in the 1:1 call.
   */
  private async takeOriginSeat(
    origin: Call,
    adder: string,
    body: Record<string, unknown>,
  ): Promise<void> {
    const kit = this.host.groupCalls();
    const callId = String(body.call_id);
    const seat: HeldSeat = { seatId: String(body.seat_id), secret: String(body.seat_secret) };
    // The handed roster is judged seat by seat, as every roster is: a person this phone would
    // not take is out of its call, never rung from here.
    // MUTATION: the roster taken whole — a modified adder brings a blocked person in.
    const session: Session = {
      callId,
      media: body.media === "VIDEO" ? "VIDEO" : "AUDIO",
      seat,
      joinSeq: 0,
      roster: new Map(),
      last: null,
      showing: new Map(),
      unnamedBeats: 0,
      unpaired: new Map(),
      saidLeft: new Map(),
      rosterSent: new Map(),
      removedPeople: new Set(),
      wakes: { leave: [], changed: [] },
      out: new Map(),
      conversationId: origin.conversationId,
      startedAtIso: new Date(origin.startedAt).toISOString(),
      addedBy: null,
      originCallId: origin.callId,
    };
    // This device's own seat is its own whatever the handed roster says of it.
    // MUTATION: not pinned — a roster naming another person on it makes this phone a stranger here.
    session.roster.set(seat.seatId, {
      userId: this.host.getUserId(),
      deviceId: await this.requireSignaling().selfDeviceId(),
    });
    await this.admitSeats(session, (body.roster as GroupRosterSeat[]) ?? [], "origin", adder);
    const roster = session.roster;
    const adderSeatId = [...roster].find(([, e]) => e.userId === adder)?.[0];
    if (!adderSeatId) {
      logger.warn("call.mesh.origin_seat_dropped", { why: "the adder is not on its roster" });
      return;
    }
    let state: GroupCallState;
    try {
      state = await kit.seats.join(callId, seat);
    } catch (err) {
      logger.warn("call.mesh.origin_seat_not_joined", {
        error: err instanceof RpcError ? err.code : err instanceof Error ? err.name : "unknown",
      });
      return;
    }
    const mine = seatOf(state, seat.seatId);
    const theirs = seatOf(state, adderSeatId);
    if (!this.host.isLive(origin) || mine?.state !== "joined" || theirs?.state !== "joined") {
      // The adder gave up, or this call ended meanwhile: the 1:1 call goes on.
      logger.info("call.mesh.origin_seat_lapsed", {});
      await this.leaveQuietly(callId, seat.seatId);
      return;
    }
    // The host is the person who placed the 1:1 call: this phone when it called, the adder
    // when the adder called. An adder that named itself host of a call it did not place is
    // claiming a right it does not have: the seat is refused, the 1:1 call goes on. A call with
    // no host (an older adder) lets nobody remove.
    // MUTATION: the host taken as the server answered it — a modified callee removes anyone.
    const host = origin.direction === "OUTGOING" ? seat.seatId : adderSeatId;
    if (state.hostSeatId !== null && state.hostSeatId !== host) {
      logger.warn("call.mesh.origin_seat_dropped", { why: "host_not_the_caller" });
      await this.leaveQuietly(callId, seat.seatId);
      return;
    }
    // Joined: the adder is told at once (relayed over the 1:1 call, before it is taken over), so
    // it reads the call now rather than at its next poll. A wake, not a word it acts on.
    void this.requireSignaling()
      .sendOriginGroupEvent(origin.callId, "group.joined", { call_id: callId })
      .catch((err: unknown) =>
        logger.info("call.mesh.joined_hint_not_sent", {
          error: err instanceof Error ? err.name : "unknown",
        }),
      );
    session.joinSeq = mine.joinSeq;
    this.session = session;
    const rung = [...roster]
      .filter(([id, e]) => e.userId !== adder && seatOf(state, id)?.state === "ringing")
      .map(([, e]) => e.userId)
      .filter(u => u !== this.host.getUserId());
    const call = await this.handler.adoptFromDirect(this.host.direct(), origin, callId, rung, {
      self: mine.joinSeq,
      peer: theirs.joinSeq,
    });
    this.startHeartbeat(call);
    await this.applyState(call, state);
  }

  // ── An add to a group call ────────────────────────────────────────────────

  private async addTo(
    call: Call,
    invitees: readonly string[],
    cert: string,
    timing: AddTiming,
  ): Promise<AddAnswer> {
    const session = this.sessionOf(call);
    const mesh = this.requireSignaling().meshOf(call.callId);
    if (!session || !mesh) throw new Error("[MeshCalls] no seat in this call to add from");
    const inCall = new Set(
      (session.last?.seats ?? [])
        .filter(s => s.state !== "gone")
        .map(s => session.roster.get(s.seatId)?.userId)
        .filter((u): u is string => u !== undefined),
    );
    if (invitees.some(u => inCall.has(u))) throw new CallAddRefusedError();
    // Someone the host removed: only the host adds them back.
    // MUTATION: let through — a non-host's add rings the person the host removed.
    if (
      invitees.some(u => session.removedPeople.has(u)) &&
      session.last?.hostSeatId !== session.seat.seatId
    ) {
      throw new CallAddRefusedError();
    }
    // The invitees' "Adding…" tiles are the screen's, from the add this phone is running
    // (`callTilesOf`): nothing is written into the call for them.
    return this.addToMesh(call, session, mesh, invitees, cert, timing);
  }

  private async addToMesh(
    call: Call,
    session: Session,
    mesh: MeshSignaling,
    invitees: readonly string[],
    cert: string,
    timing: AddTiming,
  ): Promise<AddAnswer> {
    const kit = this.host.groupCalls();
    const parties = mesh.partyIds().filter(u => mesh.party(u)?.joinSeq !== null);
    const ask: VetoAsk = {
      askId: newAskId(),
      originCallId: session.originCallId ?? call.callId,
      invitees: [...invitees],
      adderTierCert: cert,
    };
    const watch = stopwatch();
    await this.veto.ask(ask, parties, (p, a) =>
      mesh.send(p, { type: "group.veto-ask", body: wireAsk(a) }),
    );
    timing.veto_ms = watch.lap();
    const drawn = invitees.map(userId => ({ userId, seat: drawSeat() }));
    const state = await kit.seats.add(
      call.callId,
      session.seat,
      drawn.map(d => d.seat),
    );
    timing.add_ms = watch.lap();
    await this.admitSeats(
      session,
      drawn.map(d => ({ seat_id: d.seat.seatId, user_id: d.userId, device_id: null })),
      "add",
    );
    await this.applyState(call, state);
    // The roster before the ring (as in the escalation's step 5), not waited for: the ring
    // takes longer than its relay, and the invitee's join waits for neither.
    // MUTATION: awaited — the ring leaves only once every party's roster frame went.
    void this.sendRoster(session, "forced");
    const rung = await this.ringAll(session, drawn, cert, timing);
    return { callId: call.callId, rung };
  }

  /** Ring each invitee through its door with its seat; whom it rang. A failure is said per invitee. */
  private async ringAll(
    session: Session,
    invitees: ReadonlyArray<{ userId: string; seat: DrawnSeat }>,
    cert: string,
    timing: AddTiming,
  ): Promise<string[]> {
    const signaling = this.requireSignaling();
    const self = this.host.getUserId();
    const roster = this.rosterWire(session);
    const everyone = roster.map(r => r.user_id);
    // Every invitee at once: each one's door read and devices beside the others'. Whom it rang
    // keeps the invitees' order.
    // MUTATION: one invitee after another — the second person rings after the first one's ring.
    const results = await Promise.allSettled(
      invitees.map(({ userId, seat }) => {
        const ringTiming = newRingTiming();
        timing.invitees.push(ringTiming);
        return signaling.ringIntoMesh({
          callId: session.callId,
          invitee: userId,
          seatId: seat.seatId,
          seatSecret: seat.secret,
          media: session.media,
          startedAtMs: this.host.groupCalls().now(),
          roster,
          adderTierCert: cert,
          partyUserIds: everyone.filter(u => u !== userId && u !== self),
          timing: ringTiming,
        });
      }),
    );
    const rung: string[] = [];
    results.forEach((result, i) => {
      if (result.status === "fulfilled") {
        rung.push(invitees[i]!.userId);
        return;
      }
      const err = result.reason;
      // Its seat rings on the server until its window ends (MISSED): the tile says so.
      logger.warn("call.mesh.ring_failed", {
        error: err instanceof RpcError ? err.code : err instanceof Error ? err.name : "unknown",
      });
    });
    return rung;
  }

  // ── The invitee's side ────────────────────────────────────────────────────

  /**
   * A push ring (the app was not running, or locked): seated from the push alone,
   * and the mailbox asked for at once. The push carries only the ring seal; the
   * seat's secret, which a decline (and an answer) must present, is in the sealed
   * deposit. Pulled at the tap, a decline waited for the account socket to come
   * back, the pull and the open before it could leave (seconds);
   * pulled now, the ring has opened by the time it is tapped, and the decline goes
   * at once (`decline` → `declineHeldRing`).
   * MUTATION: no pull here — "a group ring seated from its push asks for its deposit
   * at once" fails.
   */
  async ringFromPush(payload: CallInvitePayload): Promise<{ busy: boolean; call?: Call }> {
    const seated = await this.ring.fromPush(payload);
    // Not awaited: the ring is seated whatever the mailbox does. A pull that cannot run
    // (no infra yet on a cold start) is said; the answer or the decline asks again.
    if (seated.call) {
      void Promise.resolve()
        .then(() => this.host.groupCalls().pull())
        .catch((err: unknown) =>
          logger.warn("call.mesh.ring_pull_failed", {
            error: err instanceof Error ? err.name : "unknown",
          }),
        );
    }
    return seated;
  }

  /**
   * A ring opened from its sealed deposit (`group.seat`): judged
   * again here — the adder paid, every person of the roster an active contact with
   * no block either way — else declined (the native ring, already shown by the
   * push, ends at once). A decline the user tapped before it opened is sent now.
   */
  onRing(ring: GroupCallRing): Promise<void> {
    // Tracked from its first line (the signaling emits synchronously, in the pull that
    // brought it): an answer waiting on that pull waits for the judgement too.
    const run = this.openRing(ring);
    const set = this.opening.get(ring.callId) ?? new Set<Promise<void>>();
    this.opening.set(ring.callId, set);
    set.add(run);
    const done = () => {
      set.delete(run);
      if (set.size === 0 && this.opening.get(ring.callId) === set) this.opening.delete(ring.callId);
    };
    run.then(done, done);
    return run;
  }

  private async openRing(ring: GroupCallRing): Promise<void> {
    const kit = this.host.groupCalls();
    const self = this.host.getUserId();
    const body = ring.body;
    const held: HeldRing = {
      callId: ring.callId,
      seat: { seatId: body.seat_id, secret: body.seat_secret },
      from: ring.from,
      conversationId: ring.conversationId,
      media: body.media,
      startedAtMs: body.started_at_ms,
      roster: body.roster,
    };
    if (!body.roster.some(s => s.user_id === self && s.seat_id === body.seat_id)) {
      logger.warn("call.mesh.ring_dropped", { why: "its seat is not this account's" });
      this.forgetRing(ring.callId);
      return;
    }
    if (takeMeshDecline(ring.callId, body.seat_id, self)) {
      await this.declineHeldRing(held);
      return;
    }
    if (kit.now() - body.started_at_ms > STALE_INVITE_MS) {
      logger.info("call.mesh.ring_stale", {});
      this.forgetRing(ring.callId);
      return;
    }
    // MUTATION: the invitee's own judgement skipped — a modified adder rings a person
    // into a call with someone that person blocks, or who is no contact of theirs.
    if (!(await this.ringAcceptable(ring))) {
      logger.info("call.mesh.ring_refused_here", {});
      await this.declineHeldRing(held);
      this.host.nativeRingEnded(ring.callId);
      return;
    }
    // A decline tapped while the ring was judged (its call seated from the push, not held
    // here yet): taken now, or it waited for a ring that had already opened — sent never, the
    // server's MISSED at 30 s, and the ring seated again under the screen that ended it.
    // MUTATION: not asked again — "a decline tapped while its ring is judged is sent as the
    // judgement ends, never rung again" fails.
    if (takeMeshDecline(ring.callId, body.seat_id, self)) {
      await this.declineHeldRing(held);
      return;
    }
    this.rings.set(ring.callId, held);
    for (const waiter of this.ringWaiters.get(ring.callId) ?? []) waiter(held);
    // Queued, not waited for: the ring is seated whatever the database does. Queued here, before
    // anything the seated ring can lead to (an answer's state, a decline) writes its own row.
    // MUTATION: awaited — a slow write holds the ring off the screen.
    void this.inHistory(ring.callId, () => this.recordRing(held, "ringing"));
    const people: RingPerson[] = body.roster
      .filter(s => s.user_id !== self)
      .map(s => ({ userId: s.user_id, phase: s.device_id === null ? "ringing" : "joined" }));
    const call = await this.ring.fromRing(
      {
        callId: ring.callId,
        addedBy: ring.from,
        ringConversationId: ring.conversationId,
        ringId: body.seat_id,
        media: body.media,
        via: ring.via ?? "pull",
        startedAtMs: body.started_at_ms,
      },
      people,
    );
    // Busy in another call: it rings out on the server (one call per phone).
    if (!call) logger.info("call.mesh.ring_not_seated", {});
  }

  private async ringAcceptable(ring: GroupCallRing): Promise<boolean> {
    const { judge } = this.host.groupCalls();
    if (!judge.paidCertOf(ring.body.adder_tier_cert, ring.from)) return false;
    const self = this.host.getUserId();
    for (const s of ring.body.roster) {
      if (s.user_id === self) continue;
      if ((await this.seatAcceptable(s.user_id, ring.callId)) !== null) return false;
    }
    return true;
  }

  /**
   * Whether this phone takes `userId` as a party of call `callId`: an active contact, no
   * block either way. Null when it does; why not otherwise. The ring's judgement and every
   * roster's, made once per call and person (`verdicts`).
   * MUTATION: read again each time — a join waits on the database before its pair.
   */
  private async seatAcceptable(userId: string, callId: string): Promise<SeatVerdict> {
    const known = this.verdictsOf(callId);
    if (known.has(userId)) return known.get(userId)!;
    const { judge } = this.host.groupCalls();
    const [contact, blocked] = await Promise.all([
      judge.isActiveContact(userId),
      judge.blockedEitherWay(userId),
    ]);
    const verdict: SeatVerdict = !contact ? "not_contact" : blocked ? "blocked" : null;
    // A block noted while this read ran stands over what the read found.
    if (!known.has(userId)) known.set(userId, verdict);
    return known.get(userId)!;
  }

  private verdictsOf(callId: string): Map<string, SeatVerdict> {
    let known = this.verdicts.get(callId);
    if (!known) {
      known = new Map();
      this.verdicts.set(callId, known);
      // Calls rung and never ended here leave theirs: the oldest go.
      while (this.verdicts.size > MAX_JUDGED_CALLS) {
        this.verdicts.delete(this.verdicts.keys().next().value as string);
      }
    }
    return known;
  }

  /** `userId` was blocked (either way): every call's judgement of them is "blocked" now. */
  noteBlocked(userId: string): void {
    for (const known of this.verdicts.values()) known.set(userId, "blocked");
  }

  /**
   * This account's contacts changed (a contact record was laid): a person every judged call
   * took is read again, and one who is no active contact any more is "not_contact" in each, as
   * a block is (`noteBlocked`): refused at their next join or roster. Only the people a call
   * took are read; nobody refused is taken back here.
   * MUTATION: the verdict kept — a contact removed mid-call is still taken at their next join.
   */
  async contactsChanged(): Promise<void> {
    const taken = new Set<string>();
    for (const known of this.verdicts.values()) {
      for (const [userId, verdict] of known) if (verdict === null) taken.add(userId);
    }
    if (taken.size === 0) return;
    const { judge } = this.host.groupCalls();
    for (const userId of taken) {
      if (await judge.isActiveContact(userId)) continue;
      for (const known of this.verdicts.values()) {
        if (known.get(userId) === null) known.set(userId, "not_contact");
      }
    }
  }

  /**
   * The only writer of a session's roster. Each seat a roster names (`seats`, from `source`) is
   * judged here, as the ring judges its own:
   *   - a seat out of this phone's call stays out;
   *   - a seat known for the same person teaches its device, if it was not known;
   *   - a seat known for another person is a conflict: the first stays;
   *   - a seat naming this account that is not this device's own seat is refused;
   *   - any other person must be an active contact with no block either way, or the seat is
   *     refused: out of this phone's call (no tile, no pair, no session here).
   * A refusal names no one in the log.
   * MUTATION: the judge skipped — a modified party's roster brings a blocked person into a
   * call where they receive this phone's media.
   */
  private async admitSeats(
    session: Session,
    seats: readonly GroupRosterSeat[],
    source: "escalation" | "origin" | "add" | "ring" | "roster",
    from: string | null = null,
  ): Promise<void> {
    const self = this.host.getUserId();
    for (const s of seats) {
      if (session.out.has(s.seat_id)) continue;
      const known = session.roster.get(s.seat_id);
      if (known) {
        if (known.userId !== s.user_id) {
          logger.warn("call.mesh.roster_conflict", {});
          continue;
        }
        if (known.deviceId === null && s.device_id !== null) known.deviceId = s.device_id;
        continue;
      }
      if (s.user_id === self) {
        if (s.seat_id !== session.seat.seatId) {
          session.out.set(s.seat_id, "refused");
          logger.warn("call.mesh.seat_refused", { why: "own_account", source });
          continue;
        }
      } else if (
        session.removedPeople.has(s.user_id) &&
        !this.hostMayReAdd(session, source, from)
      ) {
        // The host removed this person from the call: only the host brings them back. A seat
        // for them from anyone else is someone in the call this phone will not pair with.
        // MUTATION: admitted — a modified party brings back the person the host removed.
        session.out.set(s.seat_id, "refused");
        logger.warn("call.mesh.seat_refused", { why: "removed_not_host", source });
        continue;
      } else {
        const why = await this.seatAcceptable(s.user_id, session.callId);
        if (why) {
          session.out.set(s.seat_id, "refused");
          logger.warn("call.mesh.seat_refused", { why, source });
          continue;
        }
      }
      // The roster only grows: a seat belongs to one person for ever, and a person may
      // have several (the gone ones are history). Nothing a roster says removes a seat.
      // MUTATION: the person's other seats deleted — a stale roster naming a gone seat
      // takes the person's live seat out.
      session.roster.set(s.seat_id, {
        userId: s.user_id,
        deviceId: s.device_id,
        namedBy: source === "add" || source === "escalation" ? self : from,
      });
    }
  }

  /**
   * `person` was just learned removed: a live seat of theirs this phone took before it knew,
   * named by anyone but the host, is a re-add the host did not make (a modified party can name
   * the new seat before this phone hears of the removal). It goes out of this phone's call.
   * The seats refused, to be drawn with no name.
   * MUTATION: kept — a roster that outruns the removal brings the person back.
   */
  private async refuseUnhostedSeats(
    session: Session,
    state: GroupCallState,
    person: string,
  ): Promise<string[]> {
    const host = this.hostUser(session);
    const self = this.host.getUserId();
    const isHost = state.hostSeatId === session.seat.seatId;
    const refused: string[] = [];
    for (const [seatId, e] of session.roster) {
      if (e.userId !== person || session.out.has(seatId)) continue;
      const seat = seatOf(state, seatId);
      if (!seat || seat.state === "gone") continue;
      const byHost = (host !== null && e.namedBy === host) || (isHost && e.namedBy === self);
      if (byHost) continue;
      session.out.set(seatId, "refused");
      refused.push(seatId);
      logger.warn("call.mesh.seat_refused", { why: "removed_not_host", source: "removal" });
    }
    if (refused.length > 0 && this.handler.heldParties().has(person)) {
      session.showing.delete(person);
      await this.handler.partyLeft(person, true, null);
    }
    return refused;
  }

  /** The person on the call's host seat, as this phone's roster names it; null for none. */
  private hostUser(session: Session): string | null {
    const host = session.last?.hostSeatId ?? null;
    return host ? (session.roster.get(host)?.userId ?? null) : null;
  }

  /**
   * Whether a seat for a person the host removed may be taken: this phone's own add while it
   * holds the host seat, or a roster (or a handed roster) from the host itself.
   */
  private hostMayReAdd(session: Session, source: string, from: string | null): boolean {
    if (source === "add") return session.last?.hostSeatId === session.seat.seatId;
    const host = this.hostUser(session);
    return host !== null && from === host;
  }

  /**
   * The ring `seatId` of `callId` as opened here, waited for when the push seated it first.
   *
   * Bounded by a fact, never a timer: the answer asks for a pull, and the wait ends when the
   * ring opens, or when that pull has settled and every ring it brought has been judged
   * (`opening`) without this one — the deposit was not in the mailbox, or did not open as this
   * seat's ring. A pull that failed is said apart from one that came back without it. The
   * seat, not the call, is the ring: a group call keeps its id across
   * re-invitations, and an earlier ring of it held here is not the one answered.
   * MUTATION: waited for by call alone — "an answer takes the ring it answers, not an earlier
   * one of the same call" fails; a 10 s timer — "an answer waits for the pull it asked for,
   * however long it takes" fails.
   */
  private async heldRing(callId: string, seatId: string): Promise<HeldRing> {
    const opened = (): HeldRing | null => {
      const held = this.rings.get(callId);
      return held?.seat.seatId === seatId ? held : null;
    };
    const now = opened();
    if (now) return now;
    const waiters = this.ringWaiters.get(callId) ?? new Set<(ring: HeldRing) => void>();
    this.ringWaiters.set(callId, waiters);
    let onOpen!: (ring: HeldRing) => void;
    const arrived = new Promise<HeldRing>(resolve => {
      onOpen = ring => {
        if (ring.seat.seatId === seatId) resolve(ring);
      };
    });
    waiters.add(onOpen);
    const pulled = this.host
      .groupCalls()
      .pull()
      .then(
        async () => {
          // The rings that pull handed over are judged before "not there" is said.
          for (;;) {
            const judging = [...(this.opening.get(callId) ?? [])];
            if (judging.length === 0) break;
            await Promise.allSettled(judging);
          }
          return opened() ?? new RingNeverOpenedError("pulled_without_it");
        },
        (err: unknown) => {
          logger.warn("call.mesh.ring_pull_failed", {
            error: err instanceof Error ? err.name : "unknown",
          });
          return opened() ?? new RingNeverOpenedError("pull_failed");
        },
      );
    try {
      const outcome = await Promise.race([arrived, pulled]);
      if (outcome instanceof RingNeverOpenedError) throw outcome;
      return outcome;
    } finally {
      waiters.delete(onOpen);
      if (waiters.size === 0 && this.ringWaiters.get(callId) === waiters) {
        this.ringWaiters.delete(callId);
      }
    }
  }

  /** Answer the ring `call` on this device: take its seat, then offer to everyone joined. */
  async accept(call: Call): Promise<void> {
    const signaling = this.requireSignaling();
    // Told to the system's call stack first (Android). With a phone call live the answer waits
    // for it to be put on hold, and refused, throws by name before anything changes: the ring
    // goes on, nothing is sent (CallManager.acceptMesh lets it through without ending the call).
    const key = nativeCallIdOf(call);
    const video = call.callType === CallType.VIDEO;
    const line = beginSystemLine(key, "answering", { video, speaker: video });
    if (line?.otherCallLive) {
      try {
        await awaitSystemLine(key, line);
      } catch (error) {
        // The ring ended while the hold was asked for: the call is over, nothing to say.
        if (!this.host.isLive(call)) return;
        throw error;
      }
      if (!this.host.isLive(call)) return;
    }
    this.host.clearRingTimeout();
    this.host.updateCallState(CallState.CONNECTING);
    const seatId = call.mesh?.ringId;
    if (!seatId) throw new Error("[MeshCalls] a group call's ring names no seat");
    let ring: HeldRing;
    try {
      ring = await this.heldRing(call.callId, seatId);
    } catch (err) {
      // The call ended meanwhile (its ring refused here, the caller's end): nothing to answer.
      if (!this.host.isLive(call)) return;
      throw err;
    }
    if (!this.host.isLive(call)) return;
    await this.ring.initializeMedia(call);
    if (!this.host.isLive(call)) return;
    let state: GroupCallState;
    try {
      state = await this.host.groupCalls().seats.join(call.callId, ring.seat);
    } catch (err) {
      const ended = this.joinRefusalEnd(err, ring.seat.seatId);
      if (!ended) throw err;
      logger.info("call.mesh.join_refused", { reason: ended });
      if (ended === CallEndReason.REMOTE_HANGUP) {
        endAnsweredMarks(call.callId, this.host.groupCalls().now());
      }
      this.rings.delete(call.callId);
      this.forgetRing(call.callId);
      const history = this.host.groupCalls().history;
      // Answered on another device: the call was there, nothing of it here.
      await this.inHistory(call.callId, () =>
        ended === CallEndReason.ANSWERED_ELSEWHERE
          ? history.forget(call.callId)
          : history.endOwnPart(call.callId, "MISSED"),
      );
      await this.host.endCallInternal(ended, { fromServer: true });
      return;
    }
    if (!this.host.isLive(call)) {
      // The call ended here while the join was on its way: the seat it took is left, or it
      // beats for nobody until the server's silence window.
      // MUTATION: returned as before — a joined seat nobody beats keeps the others waiting.
      if (seatOf(state, ring.seat.seatId)?.state === "joined") {
        await this.leaveQuietly(call.callId, ring.seat.seatId);
      }
      return;
    }
    const mine = seatOf(state, ring.seat.seatId);
    if (mine?.state !== "joined")
      throw new Error("[MeshCalls] the join's answer shows the seat not joined");
    this.rings.delete(call.callId);
    const session: Session = {
      callId: call.callId,
      media: ring.media,
      seat: ring.seat,
      joinSeq: mine.joinSeq,
      roster: new Map(),
      last: null,
      showing: new Map(),
      unnamedBeats: 0,
      unpaired: new Map(),
      saidLeft: new Map(),
      rosterSent: new Map(),
      removedPeople: new Set(),
      wakes: { leave: [], changed: [] },
      out: new Map(),
      conversationId: ring.conversationId,
      startedAtIso: new Date(ring.startedAtMs).toISOString(),
      addedBy: ring.from,
      originCallId: null,
    };
    await this.admitSeats(session, ring.roster, "ring", ring.from);
    if (!this.host.isLive(call)) return;
    this.session = session;
    // This device is the one on its seat now: the roster it sends says so.
    const own = this.session.roster.get(ring.seat.seatId);
    if (own) own.deviceId = await signaling.selfDeviceId();
    const mesh = signaling.startMesh(call.callId);
    void signaling.tellOwnDevicesMeshTaken(call.callId, {
      seatId: ring.seat.seatId,
      media: ring.media,
      startedAtMs: ring.startedAtMs,
      partyUserIds: ring.roster.map(r => r.user_id).filter(u => u !== this.host.getUserId()),
    });
    const joined = this.joinedParties(this.session, state);
    await this.handler.startAsJoiner(call, mesh, mine.joinSeq, joined);
    this.startHeartbeat(call);
    await this.applyState(call, state);
    // Its own seat and device, to everyone joined: a party that never saw the add learns it.
    if (this.session) await this.sendRoster(this.session, "forced");
  }

  /** The end a refused join means here, or null when it is no refusal of the seat. */
  private joinRefusalEnd(err: unknown, seatId: string): CallEndReason | null {
    // The host removed this seat (a phone that comes back after it was removed): said so.
    const state = stateOfRefusal(err);
    if (state && seatOf(state, seatId)?.removed) return CallEndReason.REMOVED_FROM_CALL;
    if (isRefusal(err, GROUP_CALL_REFUSALS.seatTaken)) return CallEndReason.ANSWERED_ELSEWHERE;
    if (isRefusal(err, "CONFLICT", GROUP_CALL_REASONS.callNotLive))
      return CallEndReason.REMOTE_HANGUP;
    if (isRefusal(err, "CONFLICT", GROUP_CALL_REASONS.seatGone)) return CallEndReason.NO_ANSWER;
    if (isRefusal(err, GROUP_CALL_REFUSALS.full)) return CallEndReason.ERROR;
    return null;
  }

  /** Decline the ring `call`: on a cap, with its seat's secret; the ring ends here. */
  async decline(call: Call): Promise<void> {
    const held = this.rings.get(call.callId);
    // The ring declined is the one the call shows (its seat), never an earlier one held here.
    if (held && held.seat.seatId === call.mesh?.ringId) void this.declineHeldRing(held);
    else if (call.mesh?.ringId) {
      // Its sealed ring has not opened here yet: the decline waits for it.
      noteMeshDecline(call.callId, call.mesh.ringId, this.host.getUserId());
      void this.host
        .groupCalls()
        .pull()
        .catch((err: unknown) =>
          logger.warn("call.mesh.decline_pull_failed", {
            error: err instanceof Error ? err.name : "unknown",
          }),
        );
    }
    await this.host.endCallInternal(CallEndReason.DECLINED, { fromServer: true });
  }

  /** Send the decline of a ring this device holds, and say when it is settled. */
  private async declineHeldRing(ring: HeldRing): Promise<void> {
    this.rings.delete(ring.callId);
    this.forgetRing(ring.callId);
    try {
      await this.host.groupCalls().seats.decline(ring.callId, ring.seat);
      settleMeshDecline(ring.callId, ring.seat.seatId, "sent");
      // Android's notification ledger: the decline is done with (a no-op elsewhere).
      // MUTATION: not settled — the group ring's decline is replayed at every start.
      void settleCallDecline(ring.callId);
    } catch (err) {
      // A decline that never reached the server is its MISSED at the ring window.
      const refused = err instanceof RpcError && !err.retryable;
      if (refused) {
        settleMeshDecline(ring.callId, ring.seat.seatId, "refused");
        void settleCallDecline(ring.callId);
      }
      logger.warn("call.mesh.decline_failed", {
        error: err instanceof RpcError ? err.code : err instanceof Error ? err.name : "unknown",
      });
    }
    await this.inHistory(ring.callId, () => this.recordRing(ring, "gone", "DECLINED"));
  }

  /**
   * The ring `call` timed out here, unanswered: it ends. Nothing is sent: the
   * server's ring window is the phone's own (30 s), and marks the seat MISSED.
   */
  async missRing(call: Call): Promise<void> {
    const held = this.rings.get(call.callId);
    this.rings.delete(call.callId);
    this.forgetRing(call.callId);
    if (held) await this.inHistory(call.callId, () => this.recordRing(held, "gone", "MISSED"));
    await this.host.endCallInternal(CallEndReason.NO_ANSWER, { fromServer: true });
  }

  // ── The end ───────────────────────────────────────────────────────────────

  /**
   * This phone's part of the call ended (hang-up, error, a teardown, the server's
   * end): the pairs go, the rings this device sent that still ring end, and — an
   * end made here — the seat leaves. A lost leave is the server's SILENT at 90 s.
   */
  async ended(call: Call, opts: { fromServer?: boolean }): Promise<void> {
    const session = this.session?.callId === call.callId ? this.session : null;
    this.verdicts.delete(call.callId);
    if (call.mesh?.originCallId) this.verdicts.delete(call.mesh.originCallId);
    // Started first, while the call's signaling still holds the rings it sent. The rings this
    // device sent that nothing has settled, from its own ledger: the server's last state cannot
    // say them (an ended call answers this device its own seat alone).
    // MUTATION: read from the last state's ringing seats — a call the server ended stops no ring.
    const signaling = this.host.getSignaling();
    const openRings = signaling?.unsettledMeshRings(call.callId) ?? [];
    const cancelling =
      signaling && openRings.length > 0
        ? signaling.cancelMeshRings(call.callId, openRings)
        : Promise.resolve();
    // The parties to tell of a leave made here, held before the pairs go (`leaveAndTell`).
    const mesh = this.host.getSignaling()?.meshOf(call.callId) ?? null;
    const lastOkAt =
      this.heartbeat?.callId === call.callId
        ? this.heartbeat.lastOkAt
        : this.host.groupCalls().now();
    this.stopHeartbeat(call.callId);
    this.handler.end();
    const kit = this.host.groupCalls();
    if (!session) {
      const held = this.rings.get(call.callId);
      this.rings.delete(call.callId);
      this.forgetRing(call.callId);
      if (held && call.endReason === CallEndReason.ANSWERED_ELSEWHERE) {
        // The call was on another device of this account: nothing of it here.
        await this.inHistory(call.callId, () => kit.history.forget(call.callId));
      }
      await cancelling;
      return;
    }
    this.session = null;
    const leaving = opts.fromServer
      ? Promise.resolve()
      : this.leaveAndTell(session, mesh, lastOkAt + SERVER_SILENCE_MS + SERVER_REAP_MS);
    const recording = this.inHistory(call.callId, () =>
      kit.history.endOwnPart(call.callId, opts.fromServer ? "ENDED" : "LEFT"),
    ).catch((err: unknown) => logger.warn("call.mesh.history_failed", { error: String(err) }));
    await Promise.all([cancelling, leaving, recording]);
  }

  /**
   * This phone hung up: each joined party is sent `group.leave` first, then the seat
   * leaves. The frame never waits for the leave: a seat op can take its full round trip,
   * and the call's sessions go a few seconds after the end, so a frame sent behind a slow
   * leave was sent to nobody. A party that hears it takes this phone out at once
   * (`saidLeft`), whatever the server has heard yet. Both are this end's signals: the
   * sessions stay until they are out, or the end's wait is over.
   * MUTATION: the frame behind the leave — with a leave that never answers, nobody hears it.
   */
  private async leaveAndTell(
    session: Session,
    mesh: MeshSignaling | null,
    owedUntil: number,
  ): Promise<void> {
    const parties = mesh ? mesh.partyIds().filter(u => mesh.party(u)?.joinSeq != null).length : 0;
    const telling = mesh
      ? mesh.broadcast({ type: "group.leave", joinSeq: session.joinSeq }).then(
          () => logger.info("call.mesh.leave_frame_sent", { parties }),
          (err: unknown) =>
            // The others learn it at their next beat, as before the frame.
            logger.warn("call.mesh.leave_frame_unsent", {
              error: err instanceof Error ? err.name : "unknown",
            }),
        )
      : Promise.resolve();
    const leaving = this.leaveOwed(session.callId, session.seat.seatId, owedUntil);
    await Promise.all([telling, leaving]);
  }

  /**
   * The seat leaves; one that did not reach the server is owed (`retryOwedLeaves`) until
   * `until`. Any answer of the server settles it, a refusal too.
   */
  private async leaveOwed(callId: string, seatId: string, until: number): Promise<void> {
    try {
      await this.host.groupCalls().seats.leave(callId, seatId);
      this.owedLeaves.delete(callId);
    } catch (err) {
      const unreached =
        !(err instanceof NoCallCapError) &&
        (err instanceof DoorSocketError || !(err instanceof RpcError));
      logger.warn("call.mesh.leave_failed", {
        error: err instanceof RpcError ? err.code : err instanceof Error ? err.name : "unknown",
        owed: unreached,
      });
      // MUTATION: one try — a leave lost to the network leaves the others waiting for the
      // server's silence window.
      if (unreached && this.host.groupCalls().now() < until) {
        this.owedLeaves.set(callId, { seatId, until });
      } else {
        this.owedLeaves.delete(callId);
      }
    }
  }

  /**
   * Send again every leave still owed: the app is active again, or the network is back. One
   * past its window is dropped (the server's silence rule has taken the seat out).
   */
  async retryOwedLeaves(): Promise<void> {
    const now = this.host.groupCalls().now();
    await Promise.all(
      [...this.owedLeaves].map(([callId, owed]) => {
        if (now >= owed.until) {
          this.owedLeaves.delete(callId);
          logger.info("call.mesh.leave_owed_dropped", {});
          return Promise.resolve();
        }
        logger.info("call.mesh.leave_owed_retried", {});
        return this.leaveOwed(callId, owed.seatId, owed.until);
      }),
    );
  }

  /** The seat leaves; a failure is said (the server's SILENT is its backstop). */
  private async leaveQuietly(callId: string, seatId: string): Promise<void> {
    try {
      await this.host.groupCalls().seats.leave(callId, seatId);
    } catch (err) {
      logger.warn("call.mesh.leave_failed", {
        error: err instanceof RpcError ? err.code : err instanceof Error ? err.name : "unknown",
      });
    }
  }

  // ── Control frames ────────────────────────────────────────────────────────

  /** A group call's control frame (the veto round, the roster, an origin seat). */
  async onGroupEvent(evt: GroupCallEvent): Promise<void> {
    switch (evt.type) {
      case "group.veto-ask":
        return this.onVetoAsk(evt);
      case "group.veto-answer":
        this.veto.answered(String(evt.body.ask_id), evt.from, evt.body.ok === true);
        return;
      case "group.roster":
        return this.onRoster(evt);
      case "group.seat":
        return this.onOriginSeat(evt);
      case "group.joined":
        this.onPeerJoinedHint(evt);
        return;
    }
  }

  private async onVetoAsk(evt: GroupCallEvent): Promise<void> {
    // Only a party of a call that is live here is asked: the group call this
    // phone is in, or the answered 1:1 call it rides on. Anything else is answered nothing.
    const current = this.host.getCurrentCall();
    const ownMesh = this.requireSignaling().meshOf(evt.callId) !== null;
    const answered =
      current?.callId === evt.callId &&
      this.host.isLive(current) &&
      current.state !== CallState.CALLING &&
      current.state !== CallState.RINGING;
    if (!ownMesh && !answered) {
      logger.info("call.mesh.veto_ask_unanswered", { why: "no_live_call" });
      return;
    }
    const kit = this.host.groupCalls();
    const ask: VetoAsk = {
      askId: String(evt.body.ask_id),
      originCallId: String(evt.body.origin_call_id),
      invitees: (evt.body.invitees as string[]) ?? [],
      adderTierCert: String(evt.body.adder_tier_cert),
    };
    // Someone the host removed from this call is added back by the host alone: anyone else's
    // ask naming them is answered no.
    // MUTATION: asked as any add — a non-host brings back the person the host removed.
    const session = this.session?.callId === evt.callId ? this.session : null;
    const reAddRefused =
      session !== null &&
      ask.invitees.some(u => session.removedPeople.has(u)) &&
      this.hostUser(session) !== evt.from;
    if (reAddRefused) logger.info("call.mesh.veto_no", { why: "removed_not_host" });
    const ok =
      !reAddRefused &&
      (await answerVetoAsk(
        { adder: evt.from, callKey: evt.callId, ask, selfUserId: this.host.getUserId() },
        { judge: kit.judge, ledger: kit.vetoLedger, now: () => kit.now() },
      ));
    const signaling = this.requireSignaling();
    const mesh = signaling.meshOf(evt.callId);
    const answer = { ask_id: ask.askId, ok };
    try {
      if (mesh) await mesh.send(evt.from, { type: "group.veto-answer", body: answer });
      else await signaling.sendOriginGroupEvent(evt.callId, "group.veto-answer", answer);
    } catch (err) {
      logger.warn("call.mesh.veto_answer_unsent", {
        error: err instanceof Error ? err.name : "unknown",
      });
    }
  }

  /**
   * A party's roster: the seats this phone did not know, and the devices it learned. A
   * roster that lacks a seat this phone can name now is answered to its sender alone, every
   * time — never broadcast, and never asked again from here: the ask is the beat's alone,
   * or two parties that both lack a seat would answer each other for ever.
   */
  private async onRoster(evt: GroupCallEvent): Promise<void> {
    const seats = (evt.body.seats as GroupRosterSeat[]) ?? [];
    const follow = await this.inTurn(async () => {
      const session = this.session;
      const call = this.host.getCurrentCall();
      if (!session || session.callId !== evt.callId || !call) return null;
      const before = session.roster.size;
      await this.admitSeats(session, seats, "roster", evt.from);
      if (this.session !== session) return null;
      const lacking = this.rosterLacks(session, seats);
      logger.info("call.mesh.roster_received", {
        seats: seats.length,
        added: session.roster.size - before,
        lacking,
      });
      if (lacking) {
        // Sealed only to a party joined here: one held as rung has no join to seal to.
        // MUTATION: sent anyway — a roster from a party still ringing here throws.
        const sent = session.rosterSent.get(evt.from);
        if (this.requireSignaling().meshOf(session.callId)?.party(evt.from)?.joinSeq == null) {
          logger.info("call.mesh.roster_answer_skipped", { why: "not_joined" });
        } else if (this.rosterWire(session).every(w => sent?.has(w.seat_id))) {
          // Everything this phone would send, it sent them already at this version: this is
          // their answer, or a roster that will stay apart from ours. Never answered again.
          // MUTATION: answered every time — two phones that each refused someone answer each
          // other for ever.
          logger.info("call.mesh.roster_answer_skipped", { why: "sent" });
        } else {
          void this.sendRoster(session, "answer", evt.from);
        }
      }
      return session.last ? this.reconcile(call, session, session.last) : null;
    });
    if (follow) await follow();
  }

  /**
   * Whether `theirs` lacks a seat this phone would send now: a person it does not name at
   * all, or names only on seats gone in this phone's last state. A person it names on a
   * seat this phone does not hold as gone is not lacking: the two states may differ for a
   * beat, and answering that would have two parties answer each other until they agree.
   */
  private rosterLacks(session: Session, theirs: readonly GroupRosterSeat[]): boolean {
    const named = new Map<string, string[]>();
    for (const s of theirs) named.set(s.user_id, [...(named.get(s.user_id) ?? []), s.seat_id]);
    const gone = new Set(
      (session.last?.seats ?? []).filter(s => s.state === "gone").map(s => s.seatId),
    );
    return this.rosterWire(session).some(w => {
      const seatsOf = named.get(w.user_id);
      if (!seatsOf) return true;
      if (seatsOf.includes(w.seat_id)) return false;
      return seatsOf.every(id => gone.has(id));
    });
  }

  /** The seat the other origin party handed over the 1:1 call (it escalated). */
  private async onOriginSeat(evt: GroupCallEvent): Promise<void> {
    const waiting = this.originWaiters.get(evt.callId);
    if (waiting) {
      waiting({ from: evt.from, body: evt.body });
      return;
    }
    const current = this.host.getCurrentCall();
    const peer =
      current && (current.direction === "OUTGOING" ? current.calleeId : current.callerId);
    if (
      !current ||
      current.mesh ||
      current.callId !== evt.callId ||
      evt.body.origin_call_id !== evt.callId ||
      peer !== evt.from ||
      current.state !== CallState.CONNECTED
    ) {
      logger.info("call.mesh.origin_seat_dropped", { why: "not this 1:1 call's" });
      return;
    }
    // An honest party takes no seat an unpaid adder hands it.
    if (!this.host.groupCalls().judge.paidCertOf(String(evt.body.adder_tier_cert), evt.from)) {
      logger.info("call.mesh.origin_seat_dropped", { why: "adder_unpaid" });
      return;
    }
    await this.takeOriginSeat(current, evt.from, evt.body);
  }

  /**
   * A party's handshake under a join this phone has not seen (`MeshSignaling`):
   * the call is read now, and the join confirmed or not by the server's state.
   */
  onUnannounced(callId: string): void {
    const call = this.host.getCurrentCall();
    const session = this.session;
    if (!call || !session || session.callId !== callId) return;
    this.refreshing ??= (async () => {
      try {
        const state = await this.host.groupCalls().seats.heartbeat(callId, session.seat.seatId);
        await this.applyState(call, state);
      } catch (err) {
        logger.warn("call.mesh.unannounced_unconfirmed", {
          error: err instanceof Error ? err.name : "unknown",
        });
      } finally {
        this.refreshing = null;
      }
    })();
  }

  /**
   * `userId`'s device in this call was removed from their verified roster (`CallSignaling.removedFromRoster` has refused that device's frames already). The
   * gateway keeps its cap sockets open and its seat may beat on, so the server's word is not
   * waited for: its pair is closed now, its tile goes, and every seat the roster names for that
   * person is dropped from this phone's call for good (a person added again sits on a new seat).
   * A call left with nobody joined or ringing here ends, by name.
   * MUTATION: the seats not dropped — the removed device's next beat puts it back as a party.
   */
  async partyDeviceRemoved(callId: string, userId: string): Promise<void> {
    const end = await this.inTurn(() => this.dropRemovedDevice(callId, userId));
    if (end) await end();
  }

  private async dropRemovedDevice(
    callId: string,
    userId: string,
  ): Promise<(() => Promise<void>) | null> {
    const call = this.host.getCurrentCall();
    const session = this.session;
    if (!call || !session || session.callId !== callId) return null;
    if (!this.handler.heldParties().has(userId)) return null;
    let dropped = 0;
    for (const [seatId, entry] of session.roster) {
      if (entry.userId !== userId) continue;
      session.out.set(seatId, "device_removed");
      dropped += 1;
    }
    logger.warn("call.mesh.party_device_removed", { dropped_seats: dropped });
    session.showing.delete(userId);
    await this.handler.partyLeft(userId, true, null);
    if (this.handler.heldParties().size === 0 && this.host.isLive(call)) {
      return () => this.host.endCallInternal(CallEndReason.PEER_DEVICE_REMOVED);
    }
    return null;
  }

  /**
   * A party said it left (`group.leave`, sealed from the device that joined under
   * `joinSeq`): its pair goes, and it is out here while its seat still shows that join —
   * the leave the server has not heard yet does not keep its tile (`saidLeft`). The held
   * state takes the party out at once; an end is taken only by the first state read after
   * the word (the beat this frame asks for; if that is not allowed or fails, the next beat of
   * the tick), because the held state may be older than what that party did before leaving.
   * In the usual case that state already says the call is over (the server ended it in the
   * leaver's commit). A phone left as the only one joined ends its own part, whoever rings,
   * and its leave tells the server. A leave of a join this phone does not hold is dropped by
   * name.
   * MUTATION: no beat at the frame — "a party's leave is read at once" fails.
   */
  onPartyLeaving(callId: string, userId: string, joinSeq: number): void {
    const call = this.host.getCurrentCall();
    const session = this.session;
    if (!call || !session || session.callId !== callId) return;
    if (!this.handler.partyLeaving(userId, joinSeq)) {
      logger.info("call.mesh.leave_frame_dropped", { why: "no such join held here" });
      return;
    }
    logger.info("call.mesh.party_leaving", {});
    session.saidLeft.set(userId, { joinSeq, beats: 0 });
    void this.inTurn(async () =>
      this.session === session && session.last ? this.reconcile(call, session, session.last) : null,
    )
      .then(follow => follow?.())
      .then(() => (this.wakeAllowed(session, "leave") ? this.beat(call) : undefined))
      .catch((err: unknown) =>
        logger.warn("call.mesh.leave_read_failed", {
          error: err instanceof Error ? err.name : "unknown",
        }),
      );
  }

  // ── The host removes someone ──────────────────────────────────────────────

  /**
   * The people this phone may remove from `call` now: it sits on the call's host seat
   * (the person who placed the 1:1 call), joined, and each one is joined on the seat it
   * shows for them, and taking them out would not end the call (the server's end rule: one
   * joined once someone has left, whoever rings). A tile offers "Remove from call" for these
   * alone.
   */
  removable(call: Call): string[] {
    const session = this.sessionOf(call);
    if (!session) return [];
    return [...session.showing.keys()].filter(u => this.removableSeat(session, u) !== null);
  }

  private removableSeat(session: Session, userId: string): string | null {
    const state = session.last;
    // MUTATION: offered to every party — the server refuses, and the button lies.
    if (!state || state.ended || state.hostSeatId !== session.seat.seatId) return null;
    if (seatOf(state, session.seat.seatId)?.state !== "joined") return null;
    const seatId = session.showing.get(userId);
    const seat = seatId ? seatOf(state, seatId) : null;
    if (!seatId || seat?.state !== "joined" || session.out.has(seatId)) return null;
    const joined = state.seats.filter(s => s.state === "joined").length;
    // The server's end rule: one joined once someone has left ends the call, whoever rings.
    // MUTATION: offered when it ends the call — the host removes the last other person, and
    // everyone's call ends.
    if (joined - 1 < 2) return null;
    return seatId;
  }

  /**
   * The host removes `userId`: the server's op on the host seat's cap, then a wake
   * (`group.changed`) to every joined party, the removed one included — each reads the
   * call at once — and the answer reconciled here, which takes them out of this phone's call.
   */
  async remove(call: Call, userId: string): Promise<void> {
    const session = this.sessionOf(call);
    const mesh = this.host.getSignaling()?.meshOf(call.callId) ?? null;
    const targetSeat = session ? this.removableSeat(session, userId) : null;
    if (!session || !mesh || !targetSeat) {
      throw new Error("[MeshCalls] this phone cannot remove them from this call");
    }
    const state = await this.host.groupCalls().seats.remove(call.callId, session.seat, targetSeat);
    logger.info("call.mesh.removed_party", {});
    // The wakes are sealed now, while every party is held (the removed one included: its
    // sessions go with the state below), and delivered after this phone applied its state —
    // the host's screen never waits for a slow wake.
    // MUTATION: the state applied after the wakes — the host waits on the slowest party.
    const parties = mesh.partyIds().filter(u => mesh.party(u)?.joinSeq != null);
    const sealed = await Promise.all(
      parties.map(p =>
        mesh.seal(p, { type: "group.changed" }).catch((err: unknown) => {
          logger.warn("call.mesh.change_frame_unsent", {
            error: err instanceof Error ? err.name : "unknown",
          });
          return null;
        }),
      ),
    );
    await this.applyState(call, state);
    for (const deliver of sealed) {
      if (!deliver) continue;
      void deliver().catch((err: unknown) =>
        logger.warn("call.mesh.change_frame_unsent", {
          error: err instanceof Error ? err.name : "unknown",
        }),
      );
    }
  }

  /**
   * A party said the call changed (`group.changed`, the host removed someone): the call is
   * read now — a beat out of turn, bounded. The frame changes nothing by itself: the
   * server's answer does.
   * MUTATION: acted on the frame's word — a modified party removes anyone from any screen.
   */
  onCallChanged(callId: string): void {
    const call = this.host.getCurrentCall();
    const session = this.session;
    if (!call || !session || session.callId !== callId) return;
    if (!this.wakeAllowed(session, "changed")) return;
    this.beat(call).catch((err: unknown) =>
      logger.warn("call.mesh.change_read_failed", {
        error: err instanceof Error ? err.name : "unknown",
      }),
    );
  }

  /**
   * Whether a wake may ask for a beat now: at most WAKE_BEATS_PER_HOUR in a rolling hour.
   * MUTATION: no bound — a flood of wakes spends the seat's ops and it goes SILENT.
   */
  private wakeAllowed(session: Session, kind: "leave" | "changed"): boolean {
    const now = this.host.groupCalls().now();
    const wakes = session.wakes[kind].filter(t => now - t < 3_600_000);
    session.wakes[kind] = wakes;
    if (wakes.length >= WAKE_BEATS_PER_HOUR) {
      logger.warn("call.mesh.wake_dropped", { kind, wakes: wakes.length });
      return false;
    }
    wakes.push(now);
    return true;
  }

  // ── State ─────────────────────────────────────────────────────────────────

  /**
   * A state the server answered: recorded, then reconciled with what this phone holds — in
   * the session's turn, so two states (a beat's and an add's) never interleave their
   * actions. What must not hold the turn (a re-bind's join, an end) runs after it.
   */
  private async applyState(call: Call, state: GroupCallState): Promise<void> {
    const follow = await this.inTurn(async () => {
      const session = this.session;
      if (!session || session.callId !== state.callId) return null;
      if (!isNewer(session.last?.version, state)) return null;
      // A new version may name what a party lacks anew: answers are owed again.
      if (session.last && state.version !== session.last.version) session.rosterSent.clear();
      session.last = state;
      // The state's row, as the state and the roster read now, queued behind the rows before
      // it: the reconcile (and the ring behind it) never waits on the database.
      // MUTATION: awaited here — a slow write holds every state, and the ring, behind it.
      const view = this.sessionView(session, state);
      void this.inHistory(session.callId, async () => {
        const recording = Date.now();
        await this.writeHistory(view);
        this.recordedMs += Date.now() - recording;
      });
      return this.reconcile(call, session, state);
    });
    if (follow) await follow();
  }

  /**
   * `work` after every state, roster and removal this session took before it: everything
   * from "a state or a roster arrived" to "its actions are done". Network calls (the seat
   * ops) stay outside. A failure does not stop the chain.
   * MUTATION: no turn — two reconciles of the same state started together act twice.
   */
  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.turn.then(work);
    this.turn = turn.then(
      () => undefined,
      () => undefined,
    );
    return turn;
  }

  /**
   * The actions for `state`, done here in the turn; an end or a re-bind is handed back to
   * run after it (each makes seat ops, or enters the turn again).
   */
  private async reconcile(
    call: Call,
    session: Session,
    state: GroupCallState,
  ): Promise<(() => Promise<void>) | null> {
    const lateRefused: string[] = [];
    const { actions, showing } = reconcileMesh({
      selfSeatId: session.seat.seatId,
      roster: session.roster,
      held: this.handler.heldParties(),
      state,
      out: session.out,
      showing: session.showing,
      saidLeft: new Map(
        [...session.saidLeft].map(([u, e]) => [
          u,
          { joinSeq: e.joinSeq, readAfter: e.beats >= 1, overdue: e.beats >= SAID_LEFT_BEATS },
        ]),
      ),
    });
    // The rings this device sent are settled by the server's word, at every state: a seat that
    // rings no more (answered, declined, missed) is owed no end. An ended state names this
    // device's seat alone and settles nothing: those rings are ended by `ended`.
    // MUTATION: nothing settled — a person who answered is sent a ring end when this phone leaves.
    this.host
      .getSignaling()
      ?.settleMeshRings(
        call.callId,
        state.ended ? [] : state.seats.filter(s => s.state !== "ringing").map(s => s.seatId),
      );
    this.pruneSaidLeft(session, state);
    for (const action of actions) {
      if (action.kind === "end" && action.local) {
        // Nobody this phone can show is left: its own leave tells the server.
        logger.info("call.mesh.ended_alone", { reason: action.reason });
        return () => this.host.endCallInternal(action.reason);
      }
      if (action.kind === "end") {
        const own = seatOf(state, session.seat.seatId);
        // The server says the call is over: nothing of it is kept for a next stay.
        if (state.ended) endAnsweredMarks(call.callId, this.host.groupCalls().now());
        logger.info("call.mesh.ended_by_state", {
          own_state: own?.state ?? null,
          own_reason: own?.leftReason ?? null,
          ended: state.ended,
          end_reason: state.endReason,
        });
        return () => this.host.endCallInternal(action.reason, { fromServer: true });
      }
      if (action.kind === "rebind") return () => this.rebind(call, session, false, "silent");
      if (action.kind === "joined" && (await this.refusedNow(session, action.userId))) {
        // Judged again at every join (a re-bind included): a person blocked since their seat
        // was admitted is out of this phone's call, drawn with no name.
        // MUTATION: a join taken as admitted — a person blocked mid-call re-binds and is a
        // party again.
        lateRefused.push(action.seatId);
        showing.delete(action.userId);
        continue;
      }
      await this.act(call, session, action);
    }
    session.showing = showing;
    // A seat the host removed is out of this phone's call for good: its person's frames are
    // a stranger's, and coming back is a new seat through the veto round and the gate.
    for (const seat of state.seats) {
      if (seat.removed && seat.seatId !== session.seat.seatId) {
        session.out.set(seat.seatId, "removed");
        const person = session.roster.get(seat.seatId)?.userId;
        if (person && !session.removedPeople.has(person)) {
          session.removedPeople.add(person);
          lateRefused.push(...(await this.refuseUnhostedSeats(session, state, person)));
        }
      }
    }
    // Every live seat is drawn: the ones this phone shows nobody on, as tiles with no name.
    this.handler.showUnnamed([
      ...actions.flatMap(a => (a.kind === "unnamed" ? [a.seatId] : [])),
      ...lateRefused,
    ]);
    return null;
  }

  /**
   * Whether `userId` is refused now (`seatAcceptable`): every seat of theirs goes out of this
   * phone's call, and a party held is let go. True when refused.
   */
  private async refusedNow(session: Session, userId: string): Promise<boolean> {
    const why = await this.seatAcceptable(userId, session.callId);
    if (why === null) return false;
    logger.warn("call.mesh.seat_refused", { why, source: "judged_again" });
    for (const [seatId, e] of session.roster) {
      if (e.userId === userId && !session.out.has(seatId)) session.out.set(seatId, "refused");
    }
    if (this.handler.heldParties().has(userId)) await this.handler.partyLeft(userId, true, null);
    return true;
  }

  /**
   * `userId` was blocked (either way) while in this call: their seats go out of this phone's
   * call now — their pair closed, their tile one with no name — and the call goes on with the
   * others. A seat of theirs added later is refused at its admission, as before.
   * MUTATION: only later adds refused — a person blocked mid-call keeps receiving this
   * phone's media.
   */
  async partyBlocked(callId: string, userId: string): Promise<void> {
    this.noteBlocked(userId);
    const follow = await this.inTurn(async () => {
      const call = this.host.getCurrentCall();
      const session = this.session;
      if (!call || !session || session.callId !== callId) return null;
      if (!(await this.refusedNow(session, userId))) return null;
      session.showing.delete(userId);
      return session.last ? this.reconcile(call, session, session.last) : null;
    });
    if (follow) await follow();
  }

  /** A party's "I left" holds while its seat shows that join; gone or joined again, it goes. */
  private pruneSaidLeft(session: Session, state: GroupCallState): void {
    for (const [userId, { joinSeq }] of session.saidLeft) {
      const still = state.seats.some(
        s =>
          s.state === "joined" &&
          s.joinSeq === joinSeq &&
          session.roster.get(s.seatId)?.userId === userId,
      );
      if (!still) session.saidLeft.delete(userId);
    }
  }

  private async act(
    call: Call,
    session: Session,
    action: Exclude<MeshAction, { kind: "end" } | { kind: "rebind" }>,
  ): Promise<void> {
    const mesh = this.host.getSignaling()?.meshOf(call.callId);
    switch (action.kind) {
      case "rung":
        this.noteSeatChange(session, action.userId, "ringing", null);
        if (mesh) await this.handler.partyRung(mesh, action.userId);
        return;
      case "joined":
        this.noteSeatChange(session, action.userId, "joined", null);
        return this.handler.partyJoined({
          userId: action.userId,
          deviceId: null,
          joinSeq: action.joinSeq,
        });
      case "left":
        this.noteSeatChange(session, action.userId, "none", action.reason);
        return this.handler.partyLeft(action.userId, action.answered, action.reason);
      case "unnamed":
        // Drawn once the actions are done (`showUnnamed`); its roster is asked for at the
        // beat (`askForRoster`), never from a reconcile a roster started.
        return;
    }
  }

  /** `call.mesh.seat_changed`: what the person's seat was here, and what it is now. No ids. */
  private noteSeatChange(
    session: Session,
    userId: string,
    to: "joined" | "ringing" | "none",
    leftReason: LeftReason | null,
  ): void {
    const held = this.handler.heldParties().get(userId);
    logger.info("call.mesh.seat_changed", {
      from: held ? (held.joinSeq === null ? "ringing" : "joined") : "none",
      to,
      left_reason: leftReason,
      showing: session.showing.has(userId),
    });
  }

  /**
   * Take this device's own seat again: its seat went SILENT, or its cap
   * can no longer be presented (`freshCap`). A new join: every pair is made again,
   * this phone offering.
   */
  private async rebind(
    call: Call,
    session: Session,
    freshCap: boolean,
    why: "silent" | "seat_refused" | "no_cap" | "unreached",
  ): Promise<void> {
    const hb = this.heartbeat;
    if (hb?.rebinding) return;
    if (hb) hb.rebinding = true;
    logger.info("call.mesh.rebind", {
      why,
      fresh_cap: freshCap,
      quiet_ms: hb ? this.host.groupCalls().now() - hb.lastOkAt : null,
    });
    try {
      const seats = this.host.groupCalls().seats;
      const state = freshCap
        ? await seats.joinOnFreshCap(call.callId, session.seat)
        : await seats.join(call.callId, session.seat);
      const mine = seatOf(state, session.seat.seatId);
      if (mine?.state === "joined" && !this.host.isLive(call)) {
        // The call ended here during the re-bind: the seat it took again is left.
        await this.leaveQuietly(call.callId, session.seat.seatId);
        return;
      }
      if (mine?.state !== "joined" || !this.host.isLive(call)) return;
      logger.info("call.mesh.rebound", { fresh_cap: freshCap });
      session.joinSeq = mine.joinSeq;
      const mesh = this.requireSignaling().meshOf(call.callId);
      if (mesh) await this.handler.rejoined(mesh, mine.joinSeq, this.joinedParties(session, state));
      if (hb) {
        hb.lastOkAt = this.host.groupCalls().now();
        hb.lastOkFrom = "beat";
      }
      await this.applyState(call, state);
    } catch (err) {
      const ended = this.joinRefusalEnd(err, session.seat.seatId);
      if (ended) {
        logger.warn("call.mesh.rebind_refused", {
          reason: err instanceof RpcError ? err.code : "unknown",
          fresh_cap: freshCap,
          quiet_ms: hb ? this.host.groupCalls().now() - hb.lastOkAt : null,
        });
      }
      // A fresh-cap re-bind for beats that did not get through, answered SEAT_TAKEN: the
      // server says the seat's own binding still beats (its last beat is under the re-bind
      // window, by the server's clock). This phone still holds that bound cap: the next beat
      // decides, and only a beat on it refused SEAT_REFUSED ends the call here.
      // MUTATION: ended at once — a beat that fell between 20 and 22 s ends a live call as
      // "answered on another device".
      if (
        ended === CallEndReason.ANSWERED_ELSEWHERE &&
        freshCap &&
        why === "unreached" &&
        this.host.isLive(call)
      ) {
        return;
      }
      if (ended && this.host.isLive(call)) {
        await this.host.endCallInternal(ended, { fromServer: true });
        return;
      }
      logger.warn("call.mesh.rebind_failed", {
        error: err instanceof RpcError ? err.code : err instanceof Error ? err.name : "unknown",
      });
    } finally {
      if (hb) hb.rebinding = false;
    }
  }

  /**
   * This phone's roster: to every joined party (`forced`: an add, a join; `ask`: a beat
   * found a seat it cannot name), or to one party that lacked a seat (`answer`).
   */
  private async sendRoster(
    session: Session,
    why: "forced" | "ask" | "answer",
    to?: string,
  ): Promise<void> {
    const mesh = this.host.getSignaling()?.meshOf(session.callId);
    if (!mesh) return;
    const version = Math.max(1, session.last?.version ?? 0);
    const seats = this.rosterWire(session);
    const data = { type: "group.roster", body: { version, seats } };
    logger.info("call.mesh.roster_sent", { why, version, seats: seats.length });
    const recipients = to ? [to] : mesh.partyIds().filter(u => mesh.party(u)?.joinSeq != null);
    for (const r of recipients) {
      const sent = session.rosterSent.get(r) ?? new Set<string>();
      for (const w of seats) sent.add(w.seat_id);
      session.rosterSent.set(r, sent);
    }
    try {
      if (to) await mesh.send(to, data);
      else await mesh.broadcast(data);
    } catch (err) {
      logger.warn("call.mesh.roster_unsent", {
        error: err instanceof Error ? err.name : "unknown",
      });
    }
  }

  /**
   * The roster as sealed: the people in the call now, one seat each — this device's own,
   * and for each person the seat this phone shows them on, not gone in its last state and
   * not out of its call — with the device this phone knows joined it. At most 4, one per
   * person: what the wire takes. Departed people are history, never sent.
   * MUTATION: every roster entry sent — a call that had five people cannot ring anyone.
   */
  private rosterWire(session: Session): GroupRosterSeat[] {
    const held = this.handler.heldParties();
    const self = this.host.getUserId();
    const gone = new Set(
      (session.last?.seats ?? []).filter(s => s.state === "gone").map(s => s.seatId),
    );
    const seats: string[] = [session.seat.seatId];
    for (const seatId of session.showing.values()) {
      if (!gone.has(seatId) && !session.out.has(seatId) && session.roster.has(seatId)) {
        seats.push(seatId);
      }
    }
    return seats.flatMap(seatId => {
      const e = session.roster.get(seatId);
      if (!e) return [];
      return [
        {
          seat_id: seatId,
          user_id: e.userId,
          device_id: e.userId === self ? e.deviceId : (held.get(e.userId)?.deviceId ?? e.deviceId),
        },
      ];
    });
  }

  /** The parties joined in `state`, with the device the roster names (or none yet). */
  private joinedParties(session: Session, state: GroupCallState): MeshParty[] {
    const self = this.host.getUserId();
    return state.seats.flatMap(s => {
      const e = session.roster.get(s.seatId);
      if (!e || e.userId === self || s.state !== "joined" || session.out.has(s.seatId)) return [];
      return [{ userId: e.userId, deviceId: e.deviceId, joinSeq: s.joinSeq }];
    });
  }

  /** The people whose seats ring in the last state. */
  // ── The history (this device's own) ───────────────────────────────────

  /**
   * `write`, a history write of `callId`, once every write of it queued before has settled.
   * Answers the write's own outcome; a failure does not stop the chain.
   */
  private inHistory(callId: string, write: () => Promise<void>): Promise<void> {
    const before = this.historyLanes.get(callId) ?? Promise.resolve();
    const run = before.then(write);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.historyLanes.set(callId, settled);
    void settled.then(() => {
      if (this.historyLanes.get(callId) === settled) this.historyLanes.delete(callId);
    });
    return run;
  }

  /** The history row of `state`, as the session names its people now. */
  private sessionView(session: Session, state: GroupCallState): LocalCallView {
    const self = this.host.getUserId();
    return {
      callId: session.callId,
      media: session.media,
      conversationId: session.conversationId,
      startedAt: session.startedAtIso,
      version: state.version,
      ended: state.ended,
      endReason: state.endReason,
      parties: state.seats.flatMap(s => {
        const e = session.roster.get(s.seatId);
        if (!e) return [];
        return [
          {
            userId: e.userId,
            seatId: s.seatId,
            addedBy: e.userId === self ? session.addedBy : null,
            state: s.state,
            leftReason: s.leftReason,
          },
        ];
      }),
    };
  }

  private async writeHistory(view: LocalCallView): Promise<void> {
    try {
      await this.host.groupCalls().history.record(view);
    } catch (err) {
      logger.warn("call.mesh.history_failed", { error: String(err) });
    }
  }

  private async recordRing(
    ring: HeldRing,
    phase: "ringing" | "gone",
    reason: LeftReason | null = null,
  ): Promise<void> {
    const self = this.host.getUserId();
    const view: LocalCallView = {
      callId: ring.callId,
      media: ring.media,
      conversationId: ring.conversationId,
      startedAt: new Date(ring.startedAtMs).toISOString(),
      version: 0,
      ended: false,
      endReason: null,
      parties: ring.roster.map(s =>
        s.user_id === self
          ? {
              userId: self,
              seatId: s.seat_id,
              addedBy: ring.from,
              state: phase,
              leftReason: reason,
            }
          : {
              userId: s.user_id,
              seatId: s.seat_id,
              addedBy: null,
              state: s.device_id === null ? "ringing" : "joined",
              leftReason: null,
            },
      ),
    };
    try {
      await this.host.groupCalls().history.record(view);
      if (reason) await this.host.groupCalls().history.endOwnPart(ring.callId, reason);
    } catch (err) {
      logger.warn("call.mesh.history_failed", { error: String(err) });
    }
  }

  // ── The heartbeat ─────────────────────────────────────────────────────────

  private startHeartbeat(call: Call): void {
    this.stopHeartbeat();
    const stop = this.host.startCallTick(HEARTBEAT_MS, () => void this.beat(call));
    this.heartbeat = {
      callId: call.callId,
      stop,
      lastOkAt: this.host.groupCalls().now(),
      lastOkFrom: "start",
      rebinding: false,
    };
  }

  /**
   * One beat: the state it answers is reconciled. A beat that could not reach the
   * server is not a leave: the next one asks again — unless the seat has been
   * quiet past the re-bind window, when its cap is given up for a fresh one (a cap
   * the gateway no longer opens a socket for). Every outcome is said with its round
   * trip and the gap since the last beat the server took.
   */
  private async beat(call: Call): Promise<void> {
    const session = this.session;
    if (!this.host.isLive(call) || !session || session.callId !== call.callId) {
      this.stopHeartbeat(call.callId);
      return;
    }
    const kit = this.host.groupCalls();
    const sentAt = kit.now();
    // The words heard before this beat goes: only for them is its answer a read after.
    const heard = [...session.saidLeft.values()];
    try {
      const state = await kit.seats.heartbeat(call.callId, session.seat.seatId);
      this.noteBeat(call.callId, "answered", sentAt);
      // Each answered beat sent after a party said it left is one more beat since: the first
      // is the read an end on the word waits for (`SaidLeft.readAfter`); past the bound, a seat
      // still joined under that join is drawn with no name (`SaidLeft.overdue`).
      // MUTATION: every entry counted at the answer — a beat sent before the word ends the call
      // on the state from before the added person's join.
      for (const entry of heard) entry.beats += 1;
      await this.applyState(call, state);
      await this.askForRoster(session);
      this.repairPairs(session);
    } catch (err) {
      const state = stateOfRefusal(err);
      if (state) {
        this.noteBeat(call.callId, "refused", sentAt);
        await this.applyState(call, state);
        return;
      }
      const unreached = err instanceof DoorSocketError || !(err instanceof RpcError);
      this.noteBeat(call.callId, unreached ? "unreached" : "refused", sentAt);
      logger.warn(unreached ? "call.mesh.heartbeat_unreached" : "call.mesh.heartbeat_refused", {
        error: err instanceof RpcError ? err.code : err instanceof Error ? err.name : "unknown",
      });
      const hb = this.heartbeat;
      const quiet = hb ? sentAt - hb.lastOkAt : 0;
      // MUTATION: the seat never taken again — a phone whose cap the gateway stopped
      // opening sockets for, or whose seat a sibling holds, beats into nothing.
      if (err instanceof NoCallCapError) {
        await this.rebind(call, session, true, "no_cap");
      } else if (isRefusal(err, GROUP_CALL_REFUSALS.seatRefused)) {
        await this.rebind(call, session, true, "seat_refused");
      } else if (unreached && quiet > GROUP_CALL_REBIND_MS) {
        await this.rebind(call, session, true, "unreached");
      }
    }
  }

  /**
   * The ask, once per beat and from the beat alone: a state that still shows a live seat
   * this phone's roster cannot name sends its roster to every joined party, and whoever can
   * name it answers. Asked again at the next beat while it stays unnamed.
   * MUTATION: asked once per version — a party whose ask went unanswered never asks again.
   */
  private async askForRoster(session: Session): Promise<void> {
    if (this.session !== session || !session.last) return;
    const live = session.last.seats.filter(
      s =>
        s.state !== "gone" &&
        s.seatId !== session.seat.seatId &&
        !session.out.has(s.seatId) &&
        !session.roster.has(s.seatId),
    ).length;
    if (live === 0) {
      session.unnamedBeats = 0;
      return;
    }
    session.unnamedBeats += 1;
    logger.info("call.mesh.seat_unnamed", { live, beats: session.unnamedBeats });
    await this.sendRoster(session, "ask");
  }

  /**
   * A party the server shows joined under `j`, held here under `j`, with no pair at all for
   * two beats in a row (15–30 s; a pair's connect window is 20 s) is repaired: this phone
   * offers afresh when it joined later, and asks for an offer when it joined earlier. At
   * most MAX_PAIR_REPAIRS per (person, join); then the tile stays "Reconnecting…" and the
   * server's silence rule decides. No timer of its own: the beat is the clock, the state
   * the bound. A pair that exists is left to its own timers.
   * MUTATION: no bound — a party that never connects is offered to at every other beat.
   */
  private repairPairs(session: Session): void {
    if (this.session !== session || !session.last) return;
    const state = session.last;
    const now = new Map<string, number>();
    for (const { userId, joinSeq } of this.handler.unpaired()) {
      const seatId = session.showing.get(userId);
      const seat = seatId ? seatOf(state, seatId) : null;
      if (seat?.state === "joined" && seat.joinSeq === joinSeq) now.set(userId, joinSeq);
    }
    for (const userId of [...session.unpaired.keys()]) {
      if (!now.has(userId)) session.unpaired.delete(userId);
    }
    for (const [userId, joinSeq] of now) {
      let entry = session.unpaired.get(userId);
      if (!entry || entry.joinSeq !== joinSeq) {
        entry = { joinSeq, beats: 0, attempts: 0 };
        session.unpaired.set(userId, entry);
      }
      entry.beats += 1;
      if (entry.beats < 2 || entry.attempts >= MAX_PAIR_REPAIRS) continue;
      entry.beats = 0;
      entry.attempts += 1;
      const role = session.joinSeq > joinSeq ? "offer" : "ask";
      logger.info("call.mesh.pair_repair", { role, attempt: entry.attempts });
      void this.handler.repair(userId, role).catch((err: unknown) =>
        logger.warn("call.mesh.pair_repair_failed", {
          error: err instanceof Error ? err.name : "unknown",
        }),
      );
    }
  }

  private noteBeat(
    callId: string,
    outcome: "answered" | "refused" | "unreached",
    sentAt: number,
  ): void {
    const hb = this.heartbeat?.callId === callId ? this.heartbeat : null;
    if (!hb) return;
    const gapMs = sentAt - hb.lastOkAt;
    const fields = {
      outcome,
      rtt_ms: this.host.groupCalls().now() - sentAt,
      gap_ms: gapMs,
      gap_from: hb.lastOkFrom,
    };
    logger.debug("call.mesh.heartbeat", fields);
    if (gapMs > SERVER_SILENCE_MS / 2) logger.warn("call.mesh.heartbeat_gap", fields);
    if (outcome === "answered") {
      hb.lastOkAt = sentAt;
      hb.lastOkFrom = "beat";
    }
  }

  stopHeartbeat(callId?: string): void {
    if (!this.heartbeat || (callId && this.heartbeat.callId !== callId)) return;
    this.heartbeat.stop();
    this.heartbeat = null;
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  private sessionOf(call: Call): Session | null {
    return this.session?.callId === call.callId ? this.session : null;
  }

  private forgetRing(callId: string): void {
    this.host.getSignaling()?.forgetMeshRing(callId);
  }

  private requireSignaling() {
    const signaling = this.host.getSignaling();
    if (!signaling) throw new Error("[MeshCalls] no signaling");
    return signaling;
  }
}
