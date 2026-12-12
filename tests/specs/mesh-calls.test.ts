/**
 * The group call between this phone and the server, on anonymous seats:
 * the escalation of a 1:1 call and its media hand-off, the race of two adders,
 * the origin peer's side, an invitee's ring, judgement, answer and decline, the
 * heartbeat and its re-bind, the leave, and the veto and roster frames.
 *
 * The REAL MeshCalls, MeshCallHandler, MeshRing, MeshSignaling, VetoRound and
 * answerVetoAsk (its ledger the REAL `call_veto_asks` on node:sqlite), over a
 * scripted seat server, a scripted signaling (the doors) and a fake WebRTC.
 *
 * MUTATIONS (each fails the named case, on a Jest-mapped copy):
 *   - the 1:1 connection taken over before the peer's seat joined     → "the 1:1 media stays until both origin seats are joined, then is taken over, never closed"
 *   - the invitees rung before the peer's seat joined                  → "the 1:1 media stays until both origin seats are joined, then is taken over, never closed"
 *   - a peer that never joins left in a half-made group call           → "a peer that never takes its seat leaves the 1:1 call as it was, nobody rung"
 *   - the peer's veto skipped                                          → "the peer's no refuses the add: nothing created, nobody rung"
 *   - origin_call_escalated thrown instead of joining the winner       → "a lost escalation race takes the winner's seat and adds to the winner's call"
 *   - the peer takes a seat an unpaid adder handed it                  → "the origin peer takes its seat, and the 1:1 connection once both seats are joined"
 *   - the invitee's own judgement skipped                              → "an invitee refuses a ring it would not take: declined, never rung"
 *   - a decline tapped before the ring opened lost                     → "a decline tapped before the ring opened is sent as it opens, never rung"
 *   - SEAT_TAKEN read as a failure                                     → "a seat taken on another device ends the ring here as answered elsewhere"
 *   - the joiner offering only to parties with a known device          → "an invitee answers: takes its seat, offers to everyone joined, its siblings told"
 *   - the heartbeat on a JS setInterval, or not 15 s                   → "beats every 15 s on the call's tick, and reconciles every answer"
 *   - a seat gone SILENT ended instead of taken again                  → "a seat gone SILENT is taken again with its secret, and every pair offered anew"
 *   - an unreachable cap kept past the re-bind window                  → "a cap that cannot be reached past 20 s is given up for a fresh one"
 *   - a leave sent for an end the server made, or none for one made here → "the leave goes on the call's cap for an end made here, never for the server's"
 *   - the rings still ringing left to ring                             → "the leave goes on the call's cap for an end made here, never for the server's"
 *   - a ring timing out sends a server op                              → "a ring that times out here sends nothing: the server's window is the same"
 *   - a veto ask from a party left unanswered                          → "a party answers a veto ask of the call it is in, to the asker alone"
 *   - a seat the roster does not name kept silent                      → "a seat the roster does not name asks for the rosters; a roster that names it rings its tile"
 *   - the held ring taken by call alone, not by its seat                → "an answer takes the ring it answers, not an earlier one of the same call"
 *   - the answer's wait bounded by a timer, not by the pull it asked for → "an answer waits for the pull it asked for, however long it takes"
 *   - "not there" said before the rings the pull brought were judged    → "an answer's pull that came back without its ring fails by name, after the rings it brought were judged"
 *   - no pull when a group ring is seated from its push                 → "a group ring seated from its push asks for its deposit at once"
 *   - a decline tapped while its ring is judged not asked for again     → "a decline tapped while its ring is judged is sent as the judgement ends, never rung again"
 *   - the leave frame sent behind the leave, or not sent                → "a hang-up tells each joined party first, whatever the leave does"
 *   - no beat at a party's leave frame                                  → "a party's leave is read at once: its pair goes, and the server's state takes it out"
 *   - the leave frame read as a wake only                               → "a party that said it left is out while its seat shows that join; a new join brings it back"
 *   - a leave of a join not held here acted on                          → "a leave of a join this phone does not hold is dropped"
 *   - a removed device's pair left open                → "a party whose device left its roster is dropped now: its pair, its tile, its seat"
 *   - its seat reconciled again                                        → "a party whose device left its roster is dropped now: its pair, its tile, its seat"
 *   - a call left with nobody in it kept                               → "a call left with nobody but this phone ends, by name"
 *   - a removed device's frames still admitted                         → "a removed device's handshake under a new join is dropped, never confirmed"
 */
const TILE_EVENTS = new Set([
  "call:participant_joined",
  "call:participant_left",
  "call:state_changed",
]);
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("@/calling/native/CallKeepService", () => ({
  getCallKeepService: () => ({ updatePipStream: jest.fn(), startCallMediaService: jest.fn() }),
}));
jest.mock("@/calling/managers/WebRTCManager", () => ({
  WebRTCManager: jest.fn(),
  ensureMediaPermissions: async () => undefined,
}));
jest.mock("@/infrastructure/turn", () => ({ TurnUnavailableError: class extends Error {} }));

import {
  ESCALATION_POLL_MS,
  HEARTBEAT_MS,
  MeshCalls,
  RingNeverOpenedError,
  type MeshCallsHost,
} from "@/calling/managers/meshCalls";
import { WebRTCManager } from "@/calling/managers/WebRTCManager";
import { MeshSignaling, toMeshEvent } from "@/calling/mesh/MeshSignaling";
import { meshTilesOf } from "@/calling/mesh/meshParticipants";
import { CallSessionStore } from "@/core/use-cases/calls/callSessions";
import { CallAddRefusedError } from "@/calling/mesh/addVeto";
import { EscalationLapsedError } from "@/calling/mesh/addPicker";
import { clearMeshDeclines, noteMeshDecline } from "@/calling/mesh/meshDeclines";
import { DoorSocketError } from "@/infrastructure/delivery/DoorSocketPool";
import { RpcError } from "@/infrastructure/sync/types";
import type { GroupCallRing, GroupCallEvent } from "@/calling/managers/CallSignaling";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import {
  CallDirection,
  CallEndReason,
  CallState,
  CallType,
  type Call,
} from "@/calling/types/CallTypes";

const CALL = "9".repeat(32);
const seatOfUser = (u: string) => u.repeat(32).slice(0, 32);
const seat = (seatId: string, state: string, joinSeq: number, left_reason?: string) => ({
  seat_id: seatId,
  state,
  join_seq: joinSeq,
  ...(left_reason ? { left_reason } : {}),
});
const wire = (version: number, seats: unknown[], over: Record<string, unknown> = {}) => ({
  call_id: CALL,
  version,
  ended: false,
  seats,
  ...over,
});

function fakeWebRTC() {
  return {
    on: () => undefined,
    removeAllListeners: () => undefined,
    createPeerConnection: jest.fn(async () => undefined),
    closePeerConnection: jest.fn(),
    getPeerConnection: () => undefined,
    createOffer: jest.fn(async () => ({ type: "offer", sdp: "o" })),
    resetIceRestartAttempts: () => undefined,
    applySendBudget: jest.fn(async () => undefined),
    getConnectionStats: async () => null,
    markVideoDeferred: () => undefined,
    initializeLocalMedia: async () => ({}),
    captureConstraints: () => ({}),
    startQualityMonitoring: () => undefined,
  };
}

let f: LocalDbFixture;
beforeEach(async () => {
  f = await makeLocalDb();
});

/** Every MeshCalls a case made: its heartbeat and pairs end with the case. */
const live: MeshCalls[] = [];
afterEach(async () => {
  for (const c of live.splice(0)) {
    c.stopHeartbeat();
    c.handler.end();
  }
  clearMeshDeclines();
  jest.clearAllMocks();
  await f.close();
});

type SeatOp =
  "create" | "add" | "join" | "decline" | "leave" | "heartbeat" | "joinOnFreshCap" | "remove";

function setup(self = "a", opts: { peer?: string; origin?: Partial<Call>; idle?: boolean } = {}) {
  const peer = opts.peer ?? (self === "a" ? "b" : "a");
  const webrtc = fakeWebRTC();
  (WebRTCManager as unknown as jest.Mock).mockImplementation(() => webrtc);
  // The seat server: each op's answers in order; an Error is a refusal.
  const answers: Partial<Record<SeatOp, unknown[]>> = {};
  const ops: Array<{ op: SeatOp; args: unknown[] }> = [];
  const seatOp =
    (op: SeatOp) =>
    async (...args: unknown[]) => {
      ops.push({ op, args });
      const next = answers[op]?.shift();
      if (next instanceof Error) throw next;
      if (next === undefined) throw new Error(`no ${op} answer scripted`);
      const { parseGroupCallState } = await import("@/calling/mesh/groupCallWire");
      return parseGroupCallState(next, op);
    };
  const sealed: Array<{ to: string; data: Record<string, unknown> }> = [];
  /** While set, a roster frame waits here before it is carried (a slow relay). */
  const hold: { roster: Promise<void> | null } = { roster: null };
  const crypto = {
    targetsFor: async (u: string) => [{ userId: u, deviceId: `${u}-dev` }],
    seal: async () => ({ frame: {}, refused: [] }),
  };
  let mesh: MeshSignaling | null = null;
  const open = (id: string) =>
    (mesh = new MeshSignaling(
      id,
      new CallSessionStore(),
      () => crypto as never,
      async (to, _type, data) => {
        if (data.type === "group.roster" && hold.roster) await hold.roster;
        sealed.push({ to, data });
      },
    ));
  const origin: Array<{ type: string; body: Record<string, unknown> }> = [];
  let onOrigin: ((type: string, body: Record<string, unknown>) => void) | null = null;
  const signaling = {
    selfDeviceId: async () => `${self}-dev`,
    boundDeviceOf: () => `${peer}-dev`,
    handOverToMesh: jest.fn((_o: string, id: string, peerJoin: number) => {
      const m = open(id);
      void m.partyJoined({ userId: peer, deviceId: `${peer}-dev`, joinSeq: peerJoin });
      return m;
    }),
    startMesh: jest.fn((id: string) => open(id)),
    meshOf: (id: string) => (mesh?.callId === id ? mesh : null),
    sendOriginGroupEvent: jest.fn(
      async (_c: string, type: string, body: Record<string, unknown>) => {
        origin.push({ type, body });
        onOrigin?.(type, body);
      },
    ),
    ringIntoMesh: jest.fn(async () => 1),
    warmMeshLinks: jest.fn(),
    forgetWarmedForAdd: jest.fn(),
    cancelMeshRings: jest.fn(async () => undefined),
    unsettledMeshRings: jest.fn((): string[] => []),
    settleMeshRings: jest.fn(),
    tellOwnDevicesMeshTaken: jest.fn(async () => undefined),
    forgetMeshRing: jest.fn(),
  };
  let current: Call | null = opts.idle
    ? null
    : {
        callId: "c1",
        conversationId: "dm",
        callType: CallType.VIDEO,
        direction: self === "a" ? CallDirection.OUTGOING : CallDirection.INCOMING,
        state: CallState.CONNECTED,
        callerId: "a",
        calleeId: "b",
        isGroupCall: false,
        participants: new Map([[peer, { userId: peer } as never]]),
        startedAt: 1_000,
        connectedAt: 1_000,
        duration: 0,
        isLocalAudioMuted: false,
        isLocalVideoEnabled: true,
        isSpeakerEnabled: true,
        networkQuality: 5,
        ...opts.origin,
      };
  const ended: Array<{ reason: CallEndReason; fromServer?: boolean }> = [];
  const ticks: Array<{ ms: number; onTick: () => void; stopped: boolean }> = [];
  const nativeEnded: string[] = [];
  let clock = Date.now();
  const history = {
    record: jest.fn(async () => undefined),
    endOwnPart: jest.fn(async () => undefined),
    forget: jest.fn(async () => undefined),
  };
  const judge = {
    isActiveContact: jest.fn(async (u: string) => u !== "stranger"),
    hasRingKey: jest.fn(async () => true),
    blockedEitherWay: jest.fn(async (u: string) => u === "blocked"),
    ownTierCert: jest.fn(async () => ({ encoded: `cert-of-${self}`, paid: true })),
    paidCertOf: jest.fn((encoded: string, userId: string) => encoded === `cert-of-${userId}`),
  };
  const kit = {
    seats: {
      create: jest.fn(seatOp("create")),
      add: jest.fn(seatOp("add")),
      join: jest.fn(seatOp("join")),
      decline: jest.fn(seatOp("decline")),
      leave: jest.fn(seatOp("leave")),
      heartbeat: jest.fn(seatOp("heartbeat")),
      joinOnFreshCap: jest.fn(seatOp("joinOnFreshCap")),
      remove: jest.fn(seatOp("remove")),
    },
    judge,
    vetoLedger: f.db,
    history,
    contacts: async () => ["c", "d"],
    pull: jest.fn(async (): Promise<void> => undefined),
    now: () => clock,
  };
  const self_: { calls: MeshCalls | null } = { calls: null };
  const host: MeshCallsHost = {
    getUserId: () => self,
    getCurrentCall: () => current,
    setCurrentCall: c => {
      current = c;
    },
    updateCallState: s => {
      if (current) current.state = s;
    },
    emit: (event: string) => TILE_EVENTS.has(event),
    getWebRTCManager: () => webrtc as never,
    setWebRTCManager: () => undefined,
    getSignaling: () => signaling as never,
    resolveUserProfile: async () => ({}),
    clearCallTimers: () => undefined,
    getTurnService: () =>
      ({ ensureFresh: async () => ({ ok: true }), getWebRTCConfig: async () => ({}) }) as never,
    groupCalls: () => kit as never,
    direct: () => ({ releaseToMesh: () => undefined }),
    nativeRingEnded: callId => nativeEnded.push(callId),
    isInCall: () => current !== null,
    isLive: c => c === current,
    endCallInternal: async (reason, o) => {
      ended.push({ reason, fromServer: o?.fromServer });
      const c = current;
      current = null;
      if (c) {
        c.endReason = reason;
        await self_.calls!.ended(c, o ?? {});
      }
    },
    startRingTimeout: () => undefined,
    clearRingTimeout: () => undefined,
    startCallTick: (ms, onTick) => {
      ticks.push({ ms, onTick, stopped: false });
      const tick = ticks[ticks.length - 1]!;
      return () => {
        tick.stopped = true;
      };
    },
  };
  const calls = new MeshCalls(host);
  self_.calls = calls;
  live.push(calls);
  return {
    calls,
    kit,
    judge,
    history,
    answers,
    ops,
    signaling,
    origin,
    sealed,
    ended,
    ticks,
    nativeEnded,
    webrtc,
    advance: (ms: number) => {
      clock += ms;
    },
    setOnOrigin: (fn: typeof onOrigin) => {
      onOrigin = fn;
    },
    current: () => current,
    mesh: () => mesh,
    hold,
  };
}

/** The peer says yes to every veto ask it is sent over the 1:1 call. */
function peerAgrees(t: ReturnType<typeof setup>, ok = true) {
  t.setOnOrigin((type, body) => {
    if (type === "group.veto-ask") {
      void t.calls.onGroupEvent({
        callId: "c1",
        from: "b",
        type: "group.veto-answer",
        body: { ask_id: body.ask_id, ok },
      });
    }
  });
}

/**
 * The seats an escalation drew, read from what it sent: its own and the peer's in the create, the
 * invitee's in the add that rings it — null before that add.
 */
function drawnSeats(t: ReturnType<typeof setup>) {
  const created = t.ops.find(o => o.op === "create")!.args[0] as {
    mine: { seatId: string };
    seats: Array<{ seatId: string }>;
  };
  const added = t.ops.find(o => o.op === "add")?.args[2] as Array<{ seatId: string }> | undefined;
  return {
    mine: created.mine.seatId,
    peer: created.seats[0]!.seatId,
    createdSeats: created.seats.length,
    invitee: added?.[0]?.seatId ?? null,
  };
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
};

describe("the escalation of a 1:1 call", () => {
  it("the 1:1 media stays until both origin seats are joined, then is taken over, never closed", async () => {
    const t = setup();
    peerAgrees(t);
    // The create answers whatever seats were drawn: the server's state, read from the request.
    t.kit.seats.create.mockImplementationOnce(async (...args: unknown[]) => {
      const req = args[0] as {
        callId: string;
        mine: { seatId: string };
        seats: Array<{ seatId: string }>;
      };
      t.ops.push({ op: "create", args: [req] });
      const { parseGroupCallState } = await import("@/calling/mesh/groupCallWire");
      return parseGroupCallState(
        wire(
          1,
          [seat(req.mine.seatId, "joined", 1), ...req.seats.map(s => seat(s.seatId, "ringing", 0))],
          { call_id: req.callId },
        ),
        "create",
      );
    });
    let reads = 0;
    // What had happened by each read of the call: nothing taken over, nobody rung.
    const seenAtRead: Array<[number, number]> = [];
    t.kit.seats.heartbeat.mockImplementation(async (...args: unknown[]) => {
      const callId = args[0] as string;
      reads++;
      const s = drawnSeats(t);
      seenAtRead.push([
        t.signaling.handOverToMesh.mock.calls.length,
        t.signaling.ringIntoMesh.mock.calls.length,
      ]);
      const { parseGroupCallState } = await import("@/calling/mesh/groupCallWire");
      return parseGroupCallState(
        wire(
          reads === 1 ? 1 : 2,
          [
            seat(s.mine, "joined", 1),
            seat(s.peer, reads === 1 ? "ringing" : "joined", reads === 1 ? 0 : 2),
            ...(s.invitee ? [seat(s.invitee, "ringing", 0)] : []),
          ],
          { call_id: callId },
        ),
        "heartbeat",
      );
    });
    // The add answers the call with the invitee's seat ringing from now.
    t.kit.seats.add.mockImplementationOnce(async (...args: unknown[]) => {
      t.ops.push({ op: "add", args });
      const [callId, , fresh] = args as [string, unknown, Array<{ seatId: string }>];
      const s = drawnSeats(t);
      const { parseGroupCallState } = await import("@/calling/mesh/groupCallWire");
      return parseGroupCallState(
        wire(
          3,
          [
            seat(s.mine, "joined", 1),
            seat(s.peer, "joined", 2),
            ...fresh.map(x => seat(x.seatId, "ringing", 0)),
          ],
          { call_id: callId },
        ),
        "add",
      );
    });
    const answer = await t.calls.add(t.current()!, ["c"]);
    // The host is the person who placed the 1:1 call: here this phone (a called b).
    // MUTATION: no host named — nobody can ever remove anyone in the call.
    expect(t.ops.find(o => o.op === "create")!.args[0]).toMatchObject({
      hostSeatId: drawnSeats(t).mine,
    });
    // MUTATION: the invitee's seat in the create — its 30 s window runs while the peer joins.
    expect(drawnSeats(t).createdSeats).toBe(1);
    const opOrder = t.ops.map(o => o.op).filter(o => o !== "heartbeat");
    expect(opOrder.slice(0, 2)).toEqual(["create", "add"]);
    // The peer had not joined at the first read, it had at the second: the 1:1 call was
    // the 1:1 call, and nobody was rung, until then.
    expect(seenAtRead.slice(0, 2)).toEqual([
      [0, 0],
      [0, 0],
    ]);
    // The veto asked over the 1:1 call, then the peer's seat handed over it.
    expect(t.origin.map(o => o.type)).toEqual(["group.veto-ask", "group.seat"]);
    const seatBody = t.origin[1]!.body;
    const s = drawnSeats(t);
    expect(seatBody).toMatchObject({
      seat_id: s.peer,
      origin_call_id: "c1",
      r_hash: null,
      adder_tier_cert: "cert-of-a",
    });
    // The peer's seat names the two seats that exist; the invitee comes with the add's roster.
    expect(seatBody.roster).toEqual([
      { seat_id: s.mine, user_id: "a", device_id: "a-dev" },
      { seat_id: s.peer, user_id: "b", device_id: "b-dev" },
    ]);
    // Both seats joined: the 1:1 connection is the group call's, under the peer's seat's join.
    expect(t.signaling.handOverToMesh).toHaveBeenCalledWith("c1", answer.callId, 2);
    expect(t.webrtc.createPeerConnection).not.toHaveBeenCalled();
    expect(t.webrtc.closePeerConnection).not.toHaveBeenCalled();
    expect(t.current()).toMatchObject({ callId: answer.callId, mesh: { originCallId: "c1" } });
    // Only now the invitee is rung, through its door, with its seat and the roster.
    expect(t.signaling.ringIntoMesh).toHaveBeenCalledWith(
      expect.objectContaining({ invitee: "c", seatId: s.invitee, adderTierCert: "cert-of-a" }),
    );
    expect(answer.rung).toEqual(["c"]);
    expect(t.calls.handler.heldParties().get("c")).toEqual({
      userId: "c",
      deviceId: null,
      joinSeq: null,
    });
  });

  describe("the peer's word that it joined", () => {
    /**
     * An escalation whose server answers the peer's seat by `peerJoinedAt` (the read number at
     * which it shows joined); each read is timed, and `onRead` runs after it is answered.
     */
    function escalation(peerJoinedAt: number, onRead: (read: number, callId: string) => void) {
      const t = setup();
      peerAgrees(t);
      t.kit.seats.create.mockImplementationOnce(async (...args: unknown[]) => {
        const req = args[0] as {
          callId: string;
          mine: { seatId: string };
          seats: Array<{ seatId: string }>;
        };
        t.ops.push({ op: "create", args: [req] });
        const { parseGroupCallState } = await import("@/calling/mesh/groupCallWire");
        return parseGroupCallState(
          wire(
            1,
            [
              seat(req.mine.seatId, "joined", 1),
              ...req.seats.map(x => seat(x.seatId, "ringing", 0)),
            ],
            { call_id: req.callId },
          ),
          "create",
        );
      });
      const readAt: number[] = [];
      const adoptedAtRead: number[] = [];
      t.kit.seats.heartbeat.mockImplementation(async (...args: unknown[]) => {
        const callId = args[0] as string;
        readAt.push(Date.now());
        adoptedAtRead.push(t.signaling.handOverToMesh.mock.calls.length);
        const n = readAt.length;
        const d = drawnSeats(t);
        const joined = n >= peerJoinedAt;
        const { parseGroupCallState } = await import("@/calling/mesh/groupCallWire");
        const state = parseGroupCallState(
          wire(
            joined ? 2 : 1,
            [
              seat(d.mine, "joined", 1),
              seat(d.peer, joined ? "joined" : "ringing", joined ? 2 : 0),
              ...(d.invitee ? [seat(d.invitee, "ringing", 0)] : []),
            ],
            { call_id: callId },
          ),
          "heartbeat",
        );
        setTimeout(() => onRead(n, callId), 0);
        return state;
      });
      t.kit.seats.add.mockImplementationOnce(async (...args: unknown[]) => {
        t.ops.push({ op: "add", args });
        const [callId, , fresh] = args as [string, unknown, Array<{ seatId: string }>];
        const d = drawnSeats(t);
        const { parseGroupCallState } = await import("@/calling/mesh/groupCallWire");
        return parseGroupCallState(
          wire(
            3,
            [
              seat(d.mine, "joined", 1),
              seat(d.peer, "joined", 2),
              ...fresh.map(x => seat(x.seatId, "ringing", 0)),
            ],
            { call_id: callId },
          ),
          "add",
        );
      });
      const hint = (callId: string) =>
        t.calls.onGroupEvent({
          callId: "c1",
          from: "b",
          type: "group.joined",
          body: { call_id: callId },
        });
      return { t, readAt, adoptedAtRead, hint };
    }

    it("at adoption nothing is written for the invitee; the add's answer makes them a party, ringing", async () => {
      const e = escalation(1, () => {});
      let answerAdd: () => void = () => {};
      let inviteeAtAdd: boolean | undefined;
      e.t.kit.seats.add.mockReset();
      e.t.kit.seats.add.mockImplementation(async (...args: unknown[]) => {
        e.t.ops.push({ op: "add", args });
        inviteeAtAdd = e.t.current()?.participants.has("c");
        await new Promise<void>(r => (answerAdd = r));
        const [callId, , fresh] = args as [string, unknown, Array<{ seatId: string }>];
        const d = drawnSeats(e.t);
        const { parseGroupCallState } = await import("@/calling/mesh/groupCallWire");
        return parseGroupCallState(
          wire(
            3,
            [
              seat(d.mine, "joined", 1),
              seat(d.peer, "joined", 2),
              ...fresh.map(x => seat(x.seatId, "ringing", 0)),
            ],
            { call_id: callId },
          ),
          "add",
        );
      });
      const adding = e.t.calls.add(e.t.current()!, ["c"]);
      for (let i = 0; i < 100 && !e.t.ops.some(o => o.op === "add"); i++) await flush();
      // MUTATION: the invitee rung, or drawn, at the adoption — before its seat exists.
      expect(inviteeAtAdd).toBe(false);
      answerAdd();
      await adding;
      expect(e.t.current()?.participants.get("c")?.meshStatus).toBe("ringing");
    });

    it("seats.add failing after adoption leaves the group call with the peer alone", async () => {
      const e = escalation(1, () => {});
      e.t.kit.seats.add.mockReset();
      e.t.kit.seats.add.mockImplementation(async () => {
        throw new RpcError({ code: "SERVER_ERROR" as never, message: "boom" });
      });
      await expect(e.t.calls.add(e.t.current()!, ["c"])).rejects.toBeInstanceOf(RpcError);
      expect(e.t.current()?.mesh).toBeTruthy();
      // MUTATION: an "adding" participant left behind (the old showAdding path kept).
      const others = [...e.t.current()!.participants.keys()].filter(u => u !== "a");
      expect(others).toEqual(["b"]);
    });

    it("the adder reads the server at the peer's hint, not at the next poll", async () => {
      let hint: (callId: string) => Promise<void> = async () => {};
      const e = escalation(2, (read, callId) => {
        if (read === 1) void hint(callId);
      });
      hint = e.hint;
      await e.t.calls.add(e.t.current()!, ["c"]);
      expect(e.readAt.length).toBeGreaterThanOrEqual(2);
      // MUTATION: the hint ignored — the second read waits for the 1 s poll.
      expect(e.readAt[1]! - e.readAt[0]!).toBeLessThan(ESCALATION_POLL_MS / 2);
    });

    it("a hint with the server still showing the seat ringing adopts nothing", async () => {
      let hint: (callId: string) => Promise<void> = async () => {};
      const e = escalation(3, (read, callId) => {
        if (read === 1) void hint(callId);
      });
      hint = e.hint;
      await e.t.calls.add(e.t.current()!, ["c"]);
      // The hint's read still said ringing: nothing was taken over at it.
      // MUTATION: the hint trusted over the server — the 1:1 call taken over at the hint.
      expect(e.adoptedAtRead.slice(0, 3)).toEqual([0, 0, 0]);
      expect(e.t.signaling.handOverToMesh).toHaveBeenCalledTimes(1);
      // The poll stays the fallback: the join the server showed later was read.
      expect(e.readAt[2]! - e.readAt[1]!).toBeGreaterThanOrEqual(ESCALATION_POLL_MS - 50);
    });

    it("the peer tells the adder over the 1:1 call once it joined its seat", async () => {
      const t = setup("b");
      t.answers.join = [
        wire(2, [
          seat(seatOfUser("a"), "joined", 1),
          seat(seatOfUser("b"), "joined", 2),
          seat(seatOfUser("c"), "ringing", 0),
        ]),
      ];
      await t.calls.onGroupEvent({
        callId: "c1",
        from: "a",
        type: "group.seat",
        body: {
          call_id: CALL,
          seat_id: seatOfUser("b"),
          seat_secret: "2".repeat(64),
          media: "VIDEO",
          started_at_ms: 1_000,
          origin_call_id: "c1",
          r_hash: null,
          roster: [
            { seat_id: seatOfUser("a"), user_id: "a", device_id: "a-dev" },
            { seat_id: seatOfUser("b"), user_id: "b", device_id: "b-dev" },
            { seat_id: seatOfUser("c"), user_id: "c", device_id: null },
          ],
          adder_tier_cert: "cert-of-a",
        },
      });
      // MUTATION: no hint sent — the adder learns of the join at its next poll.
      expect(t.signaling.sendOriginGroupEvent).toHaveBeenCalledWith("c1", "group.joined", {
        call_id: CALL,
      });
      // Before the 1:1 call was taken over: the hint rides it.
      expect(t.signaling.sendOriginGroupEvent.mock.invocationCallOrder[0]!).toBeLessThan(
        t.signaling.handOverToMesh.mock.invocationCallOrder[0]!,
      );
    });
  });

  it("a peer that never takes its seat leaves the 1:1 call as it was, nobody rung", async () => {
    const t = setup();
    peerAgrees(t);
    t.kit.seats.create.mockImplementationOnce(async (...args: unknown[]) => {
      const req = args[0] as {
        callId: string;
        mine: { seatId: string };
        seats: Array<{ seatId: string }>;
      };
      t.ops.push({ op: "create", args: [req] });
      const { parseGroupCallState } = await import("@/calling/mesh/groupCallWire");
      return parseGroupCallState(
        wire(
          1,
          [seat(req.mine.seatId, "joined", 1), ...req.seats.map(x => seat(x.seatId, "ringing", 0))],
          {
            call_id: req.callId,
          },
        ),
        "create",
      );
    });
    t.kit.seats.heartbeat.mockImplementation(async (...args: unknown[]) => {
      const callId = args[0] as string;
      const s = drawnSeats(t);
      // Past the wait at once: the clock moves with every read.
      t.advance(11_000);
      const { parseGroupCallState } = await import("@/calling/mesh/groupCallWire");
      return parseGroupCallState(
        wire(1, [seat(s.mine, "joined", 1), seat(s.peer, "ringing", 0)], {
          call_id: callId,
        }),
        "heartbeat",
      );
    });
    t.answers.leave = [wire(2, [])];
    const origin = t.current();
    const before = structuredClone([...origin!.participants]);
    await expect(t.calls.add(origin!, ["c"])).rejects.toBeInstanceOf(EscalationLapsedError);
    expect(t.current()).toBe(origin);
    // Lapsed before adoption: the 1:1 call's people are deep-equal to what they were.
    expect([...origin!.participants]).toEqual(before);
    expect(meshTilesOf(origin!, "a")).toEqual([]);
    // Lapsed: the doors read for the add go with it.
    expect(t.signaling.forgetWarmedForAdd).toHaveBeenCalledWith("c1");
    expect(t.signaling.handOverToMesh).not.toHaveBeenCalled();
    expect(t.signaling.ringIntoMesh).not.toHaveBeenCalled();
    expect(t.ops.map(o => o.op).filter(o => o !== "heartbeat")).toEqual(["create", "leave"]);
  });

  it("a veto-refused escalation leaves the 1:1 call's people as before the tap", async () => {
    const t = setup();
    peerAgrees(t, false);
    const origin = t.current()!;
    const before = structuredClone([...origin.participants]);
    await expect(t.calls.add(origin, ["c"])).rejects.toBeInstanceOf(CallAddRefusedError);
    // MUTATION: a participant written for the invitee — the 1:1 call holds a person nobody added.
    expect(t.current()).toBe(origin);
    expect(origin.mesh).toBeUndefined();
    expect([...origin.participants]).toEqual(before);
    expect(meshTilesOf(origin, "a")).toEqual([]);
  });

  it("the peer's no refuses the add: nothing created, nobody rung", async () => {
    const t = setup();
    peerAgrees(t, false);
    await expect(t.calls.add(t.current()!, ["c"])).rejects.toBeInstanceOf(CallAddRefusedError);
    expect(t.ops).toEqual([]);
    expect(t.signaling.ringIntoMesh).not.toHaveBeenCalled();
  });

  it("the invitees' doors are read once this phone may add them, before the veto's answer", async () => {
    const t = setup();
    // How many frames had gone over the 1:1 call when the doors were read.
    const framesAtWarm: number[] = [];
    t.signaling.warmMeshLinks.mockImplementation(() => framesAtWarm.push(t.origin.length));
    peerAgrees(t, false);
    await expect(t.calls.add(t.current()!, ["c"])).rejects.toBeInstanceOf(CallAddRefusedError);
    // MUTATION: no warm — the door is read only after the veto, the create and the join.
    expect(t.signaling.warmMeshLinks).toHaveBeenCalledWith("c1", ["c"]);
    expect(framesAtWarm).toEqual([0]);
    // Refused: the doors read for it go with it.
    // MUTATION: kept — they wait for a hand-over that never comes.
    expect(t.signaling.forgetWarmedForAdd).toHaveBeenCalledWith("c1");
  });

  it("an invitee this phone may not add gets no door read", async () => {
    const t = setup();
    peerAgrees(t);
    await expect(t.calls.add(t.current()!, ["stranger"])).rejects.toBeInstanceOf(
      CallAddRefusedError,
    );
    // MUTATION: the warm started before `adderMayAdd` — a refused add reads the person's door.
    expect(t.signaling.warmMeshLinks).not.toHaveBeenCalled();
    expect(t.origin).toEqual([]);
  });

  it("a 1:1 peer this phone would refuse is no first pair: nothing created", async () => {
    const t = setup();
    peerAgrees(t);
    t.judge.blockedEitherWay.mockImplementation(async (u: string) => u === "b");
    // MUTATION: adopted anyway — a blocked peer becomes the group call's first pair.
    await expect(t.calls.add(t.current()!, ["c"])).rejects.toBeInstanceOf(CallAddRefusedError);
    expect(t.ops.filter(o => o.op === "create")).toEqual([]);
  });

  it("this device's own check refuses an invitee it could not ring: nothing is asked", async () => {
    const t = setup();
    await expect(t.calls.add(t.current()!, ["blocked"])).rejects.toBeInstanceOf(
      CallAddRefusedError,
    );
    expect(t.origin).toEqual([]);
  });

  it("a lost escalation race takes the winner's seat and adds to the winner's call", async () => {
    const t = setup();
    peerAgrees(t);
    const winner = "7".repeat(32);
    t.answers.create = [
      new RpcError({
        code: "CONFLICT",
        message: "origin_call_escalated",
        retryable: false,
        details: { reason: "origin_call_escalated", call_id: winner },
      }),
    ];
    const mySeat = seatOfUser("a");
    const theirs = seatOfUser("b");
    t.answers.join = [
      wire(2, [seat(theirs, "joined", 1), seat(mySeat, "joined", 2)], { call_id: winner }),
    ];
    t.answers.add = [
      wire(
        3,
        [seat(theirs, "joined", 1), seat(mySeat, "joined", 2), seat("c".repeat(32), "ringing", 0)],
        {
          call_id: winner,
        },
      ),
    ];
    let settled = false;
    const adding = t.calls.add(t.current()!, ["c"]);
    void adding.then(
      () => (settled = true),
      () => (settled = true),
    );
    await flush();
    // The first create was refused: the add is still running (its tiles stay "Adding…") until
    // the add through the winner's call settles.
    // MUTATION: the add over at the refused create — the pending add cleared before the winner's.
    expect(settled).toBe(false);
    // The winner's seat for this device arrives over the 1:1 call.
    await t.calls.onGroupEvent({
      callId: "c1",
      from: "b",
      type: "group.seat",
      body: {
        call_id: winner,
        seat_id: mySeat,
        seat_secret: "1".repeat(64),
        media: "VIDEO",
        started_at_ms: 1_000,
        origin_call_id: "c1",
        r_hash: null,
        roster: [
          { seat_id: theirs, user_id: "b", device_id: "b-dev" },
          { seat_id: mySeat, user_id: "a", device_id: "a-dev" },
        ],
        adder_tier_cert: "cert-of-b",
      },
    });
    await flush();
    // The add to the winner's call asks the winner's veto over the group call.
    const ask = t.sealed.find(s => s.data.type === "group.veto-ask");
    expect(ask?.to).toBe("b");
    await t.calls.onGroupEvent({
      callId: winner,
      from: "b",
      type: "group.veto-answer",
      body: { ask_id: (ask!.data.body as { ask_id: string }).ask_id, ok: true },
    });
    const answer = await adding;
    expect(answer.callId).toBe(winner);
    expect(t.current()?.callId).toBe(winner);
    expect(t.ops.map(o => o.op).filter(o => o !== "heartbeat")).toEqual(["create", "join", "add"]);
    expect(t.signaling.handOverToMesh).toHaveBeenCalledWith("c1", winner, 1);
  });
});

describe("the origin peer's side", () => {
  const seatEvent = (cert = "cert-of-a"): GroupCallEvent => ({
    callId: "c1",
    from: "a",
    type: "group.seat",
    body: {
      call_id: CALL,
      seat_id: seatOfUser("b"),
      seat_secret: "2".repeat(64),
      media: "VIDEO",
      started_at_ms: 1_000,
      origin_call_id: "c1",
      r_hash: null,
      roster: [
        { seat_id: seatOfUser("a"), user_id: "a", device_id: "a-dev" },
        { seat_id: seatOfUser("b"), user_id: "b", device_id: "b-dev" },
        { seat_id: seatOfUser("c"), user_id: "c", device_id: null },
      ],
      adder_tier_cert: cert,
    },
  });

  it("the origin peer takes its seat, and the 1:1 connection once both seats are joined", async () => {
    const t = setup("b");
    t.answers.join = [
      wire(2, [
        seat(seatOfUser("a"), "joined", 1),
        seat(seatOfUser("b"), "joined", 2),
        seat(seatOfUser("c"), "ringing", 0),
      ]),
    ];
    await t.calls.onGroupEvent(seatEvent());
    expect(t.kit.seats.join).toHaveBeenCalledWith(CALL, {
      seatId: seatOfUser("b"),
      secret: "2".repeat(64),
    });
    expect(t.signaling.handOverToMesh).toHaveBeenCalledWith("c1", CALL, 1);
    expect(t.current()?.callId).toBe(CALL);
    expect(t.webrtc.createPeerConnection).not.toHaveBeenCalled();
    expect(t.calls.handler.heldParties().get("c")?.joinSeq).toBeNull();
    expect(t.ticks.map(x => x.ms)).toEqual([HEARTBEAT_MS]);
  });

  it("the handed roster is judged: a blocked third person is not taken, the seat is", async () => {
    const t = setup("b");
    t.answers.join = [
      wire(2, [
        seat(seatOfUser("a"), "joined", 1),
        seat(seatOfUser("b"), "joined", 2),
        seat(seatOfUser("e"), "ringing", 0),
      ]),
    ];
    const evt = seatEvent();
    (evt.body as { roster: unknown[] }).roster = [
      { seat_id: seatOfUser("a"), user_id: "a", device_id: "a-dev" },
      { seat_id: seatOfUser("b"), user_id: "b", device_id: "b-dev" },
      { seat_id: seatOfUser("e"), user_id: "blocked", device_id: null },
    ];
    await t.calls.onGroupEvent(evt);
    expect(t.kit.seats.join).toHaveBeenCalled();
    expect(t.current()?.callId).toBe(CALL);
    // MUTATION: the handed roster taken whole — the blocked person is rung here.
    expect(t.calls.handler.heldParties().has("blocked")).toBe(false);
    expect(t.current()?.participants.has("blocked")).toBe(false);
  });

  it("refuses a seat whose call names as host someone who did not place the 1:1 call", async () => {
    // This phone (a) called b; b escalates and names its own seat the host.
    const t = setup("a");
    const forged = (host: string | null) =>
      wire(
        2,
        [
          seat(seatOfUser("a"), "joined", 2),
          seat(seatOfUser("b"), "joined", 1),
          seat(seatOfUser("c"), "ringing", 0),
        ],
        host ? { host_seat_id: host } : {},
      );
    const fromB: GroupCallEvent = {
      callId: "c1",
      from: "b",
      type: "group.seat",
      body: {
        call_id: CALL,
        seat_id: seatOfUser("a"),
        seat_secret: "1".repeat(64),
        media: "VIDEO",
        started_at_ms: 1_000,
        origin_call_id: "c1",
        r_hash: null,
        roster: [
          { seat_id: seatOfUser("a"), user_id: "a", device_id: "a-dev" },
          { seat_id: seatOfUser("b"), user_id: "b", device_id: "b-dev" },
          { seat_id: seatOfUser("c"), user_id: "c", device_id: null },
        ],
        adder_tier_cert: "cert-of-b",
      },
    };
    t.answers.join = [forged(seatOfUser("b"))];
    t.answers.leave = [wire(3, [])];
    await t.calls.onGroupEvent(fromB);
    // MUTATION: the server's host taken as it is — a modified callee can remove anyone.
    expect(t.current()?.callId).toBe("c1");
    expect(t.kit.seats.leave).toHaveBeenCalledWith(CALL, seatOfUser("a"));
    // The caller named host, or no host at all (an older adder): the seat is taken.
    for (const host of [seatOfUser("a"), null]) {
      const u = setup("a");
      u.answers.join = [forged(host)];
      await u.calls.onGroupEvent(fromB);
      expect(u.current()?.callId).toBe(CALL);
    }
  });

  it("its own seat is its own whatever the handed roster names on it", async () => {
    const t = setup("b");
    t.answers.join = [
      wire(2, [
        seat(seatOfUser("a"), "joined", 1),
        seat(seatOfUser("b"), "joined", 2),
        seat(seatOfUser("c"), "ringing", 0),
      ]),
    ];
    const evt = seatEvent();
    (evt.body as { roster: Array<Record<string, unknown>> }).roster[1] = {
      seat_id: seatOfUser("b"),
      user_id: "c",
      device_id: null,
    };
    await t.calls.onGroupEvent(evt);
    expect(t.current()?.callId).toBe(CALL);
    const roster = (t.calls as unknown as { session: { roster: Map<string, { userId: string }> } })
      .session.roster;
    // MUTATION: not pinned — this phone's own seat is someone else's here.
    expect(roster.get(seatOfUser("b"))?.userId).toBe("b");
  });

  it("takes no seat an unpaid adder hands it, and stays in the 1:1 call", async () => {
    const t = setup("b");
    t.judge.paidCertOf.mockReturnValue(false);
    await t.calls.onGroupEvent(seatEvent("cert-of-nobody"));
    expect(t.kit.seats.join).not.toHaveBeenCalled();
    expect(t.current()?.callId).toBe("c1");
  });
});

describe("an invitee", () => {
  const ring = (over: Partial<GroupCallRing["body"]> = {}, from = "a"): GroupCallRing => ({
    callId: CALL,
    from,
    fromDeviceId: `${from}-dev`,
    conversationId: "dm-ac",
    body: {
      call_id: CALL,
      seat_id: seatOfUser("c"),
      seat_secret: "3".repeat(64),
      media: "AUDIO",
      started_at_ms: Date.now(),
      origin_call_id: null,
      r_hash: "4".repeat(64),
      roster: [
        { seat_id: seatOfUser("a"), user_id: "a", device_id: "a-dev" },
        { seat_id: seatOfUser("b"), user_id: "b", device_id: "b-dev" },
        { seat_id: seatOfUser("c"), user_id: "c", device_id: null },
      ],
      adder_tier_cert: `cert-of-${from}`,
      ...over,
    },
  });

  it("an invitee answers: takes its seat, offers to everyone joined, its siblings told", async () => {
    const t = setup("c", { idle: true });
    t.answers.join = [
      wire(4, [
        seat(seatOfUser("a"), "joined", 1),
        seat(seatOfUser("b"), "joined", 2),
        seat(seatOfUser("c"), "joined", 3),
      ]),
    ];
    await t.calls.onRing(ring());
    const call = t.current()!;
    expect(call).toMatchObject({
      callId: CALL,
      state: CallState.RINGING,
      mesh: { ringId: seatOfUser("c") },
    });
    expect([...call.participants.keys()].sort()).toEqual(["a", "b"]);
    await t.calls.accept(call);
    expect(t.kit.seats.join).toHaveBeenCalledWith(CALL, {
      seatId: seatOfUser("c"),
      secret: "3".repeat(64),
    });
    expect(t.signaling.startMesh).toHaveBeenCalledWith(CALL);
    expect(t.signaling.tellOwnDevicesMeshTaken).toHaveBeenCalledWith(
      CALL,
      expect.objectContaining({ seatId: seatOfUser("c") }),
    );
    // The later joiner offers to everyone joined, under its join; then its roster (its
    // own seat and device) to the same parties.
    expect(t.sealed.map(s => [s.to, s.data.type, s.data.joinSeq])).toEqual([
      ["a", "call.mesh.offer", 3],
      ["b", "call.mesh.offer", 3],
      ["a", "group.roster", undefined],
      ["b", "group.roster", undefined],
    ]);
    const roster = t.sealed[2]!.data.body as { seats: Array<Record<string, unknown>> };
    expect(roster.seats).toContainEqual({
      seat_id: seatOfUser("c"),
      user_id: "c",
      device_id: "c-dev",
    });
    expect(t.ticks.map(x => x.ms)).toEqual([HEARTBEAT_MS]);
  });

  it("an invitee refuses a ring it would not take: declined, never rung", async () => {
    for (const bad of [
      ring({ adder_tier_cert: "cert-of-nobody" }),
      ring({
        roster: [
          { seat_id: seatOfUser("a"), user_id: "a", device_id: "a-dev" },
          { seat_id: seatOfUser("s"), user_id: "stranger", device_id: "s-dev" },
          { seat_id: seatOfUser("c"), user_id: "c", device_id: null },
        ],
      }),
    ]) {
      const t = setup("c", { idle: true });
      t.answers.decline = [wire(2, [])];
      await t.calls.onRing(bad);
      expect(t.current()).toBeNull();
      expect(t.kit.seats.decline).toHaveBeenCalledWith(CALL, {
        seatId: seatOfUser("c"),
        secret: "3".repeat(64),
      });
      expect(t.nativeEnded).toEqual([CALL]);
    }
  });

  it("a decline tapped before the ring opened is sent as it opens, never rung", async () => {
    const t = setup("c", { idle: true });
    noteMeshDecline(CALL, seatOfUser("c"), "c");
    t.answers.decline = [wire(2, [])];
    await t.calls.onRing(ring());
    expect(t.current()).toBeNull();
    expect(t.kit.seats.decline).toHaveBeenCalledTimes(1);
    expect(t.history.endOwnPart).toHaveBeenCalledWith(CALL, "DECLINED");
  });

  it("a seat taken on another device ends the ring here as answered elsewhere", async () => {
    const t = setup("c", { idle: true });
    t.answers.join = [
      new RpcError({
        code: "SEAT_TAKEN",
        message: "seat_taken",
        retryable: false,
        details: { reason: "seat_taken", state: wire(4, [seat(seatOfUser("c"), "joined", 3)]) },
      }),
    ];
    await t.calls.onRing(ring());
    await t.calls.accept(t.current()!);
    expect(t.ended).toEqual([{ reason: CallEndReason.ANSWERED_ELSEWHERE, fromServer: true }]);
    expect(t.history.forget).toHaveBeenCalledWith(CALL);
  });

  /** The push's ring of `seatId` (the app was not running): seated before its deposit opens. */
  const pushRing = (seatId: string) => ({
    callId: CALL,
    conversationId: "",
    callerId: "a",
    callType: CallType.AUDIO,
    isGroupCall: false,
    timestamp: Date.now(),
    callKind: "mesh" as const,
    ringId: seatId,
  });
  const joinedAs = (seatId: string) =>
    wire(4, [seat(seatOfUser("a"), "joined", 1), seat(seatId, "joined", 3)]);
  const ringOn = (seatId: string) =>
    ring({
      seat_id: seatId,
      roster: [
        { seat_id: seatOfUser("a"), user_id: "a", device_id: "a-dev" },
        { seat_id: seatId, user_id: "c", device_id: null },
      ],
    });

  it("an answer takes the ring it answers, not an earlier one of the same call", async () => {
    // Declined, then added again into the same call — a new seat. The earlier
    // ring is held here; the push rings the new one, whose deposit opens at the answer's pull.
    const t = setup("c", { idle: true });
    const OLD = seatOfUser("e");
    const NEW = seatOfUser("f");
    await t.calls.onRing(ringOn(OLD));
    await t.calls.ringFromPush(pushRing(NEW));
    expect(t.current()?.mesh?.ringId).toBe(NEW);
    t.kit.pull.mockImplementation(async () => {
      await t.calls.onRing(ringOn(NEW));
    });
    t.answers.join = [joinedAs(NEW)];
    await t.calls.accept(t.current()!);
    expect(t.kit.seats.join).toHaveBeenCalledWith(CALL, { seatId: NEW, secret: "3".repeat(64) });
  });

  it("an answer waits for the pull it asked for, however long it takes", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick"] });
    try {
      const t = setup("c", { idle: true });
      const SEAT = seatOfUser("c");
      await t.calls.ringFromPush(pushRing(SEAT));
      let pulled!: () => void;
      t.kit.pull.mockImplementation(
        () =>
          new Promise<void>(resolve => {
            pulled = resolve;
          }),
      );
      t.answers.join = [joinedAs(SEAT)];
      const answering = t.calls.accept(t.current()!);
      // A slow mailbox: longer than any timer the answer could have held.
      jest.advanceTimersByTime(60_000);
      await flush();
      expect(t.kit.seats.join).not.toHaveBeenCalled();
      await t.calls.onRing(ringOn(SEAT));
      pulled();
      await answering;
      expect(t.kit.seats.join).toHaveBeenCalledWith(CALL, { seatId: SEAT, secret: "3".repeat(64) });
    } finally {
      jest.useRealTimers();
    }
  });

  it("an answer's pull that came back without its ring fails by name, after the rings it brought were judged", async () => {
    const t = setup("c", { idle: true });
    const SEAT = seatOfUser("c");
    await t.calls.ringFromPush(pushRing(SEAT));
    // The pull hands its ring to the signaling, which opens it without waiting (an emit): the
    // judgement (reads of this phone's database) is still running when the pull settles.
    t.judge.isActiveContact.mockImplementation(async (u: string) => {
      await new Promise(r => setImmediate(r));
      return u !== "stranger";
    });
    t.kit.pull.mockImplementation(async () => {
      void t.calls.onRing(ringOn(SEAT));
    });
    t.answers.join = [joinedAs(SEAT)];
    await t.calls.accept(t.current()!);
    expect(t.kit.seats.join).toHaveBeenCalledTimes(1);

    // A pull with nothing of this ring in it: the answer fails as that, not as a timeout.
    const u = setup("c", { idle: true });
    await u.calls.ringFromPush(pushRing(SEAT));
    await expect(u.calls.accept(u.current()!)).rejects.toEqual(
      new RingNeverOpenedError("pulled_without_it"),
    );
    // A pull that failed is said apart.
    const v = setup("c", { idle: true });
    await v.calls.ringFromPush(pushRing(SEAT));
    v.kit.pull.mockImplementation(async () => {
      throw new Error("offline");
    });
    await expect(v.calls.accept(v.current()!)).rejects.toMatchObject({ why: "pull_failed" });
  });

  it("a group ring seated from its push asks for its deposit at once", async () => {
    // The decline waited for the pull it asked for at the tap — the account
    // socket back, the page read, the ring opened — seconds before it could leave.
    const t = setup("c", { idle: true });
    await t.calls.ringFromPush(pushRing(seatOfUser("c")));
    expect(t.current()?.state).toBe(CallState.RINGING);
    expect(t.kit.pull).toHaveBeenCalledTimes(1);
  });

  it("a decline tapped while its ring is judged is sent as the judgement ends, never rung again", async () => {
    const t = setup("c", { idle: true });
    const SEAT = seatOfUser("c");
    await t.calls.ringFromPush(pushRing(SEAT));
    let judged!: () => void;
    t.judge.isActiveContact.mockImplementationOnce(
      () =>
        new Promise<boolean>(resolve => {
          judged = () => resolve(true);
        }),
    );
    t.answers.decline = [wire(2, [])];
    const opening = t.calls.onRing(ringOn(SEAT));
    await flush();
    await t.calls.decline(t.current()!);
    expect(t.current()).toBeNull();
    judged();
    await opening;
    expect(t.kit.seats.decline).toHaveBeenCalledWith(CALL, {
      seatId: SEAT,
      secret: "3".repeat(64),
    });
    expect(t.current()).toBeNull();
  });

  it("a ring that times out here sends nothing: the server's window is the same", async () => {
    const t = setup("c", { idle: true });
    await t.calls.onRing(ring());
    await t.calls.missRing(t.current()!);
    expect(t.ops).toEqual([]);
    expect(t.ended).toEqual([{ reason: CallEndReason.NO_ANSWER, fromServer: true }]);
    expect(t.history.endOwnPart).toHaveBeenCalledWith(CALL, "MISSED");
  });
});

describe("in the call", () => {
  /** This phone (b), the origin peer, in a call with a and c. */
  async function inCall() {
    const t = setup("b");
    t.answers.join = [
      wire(2, [
        seat(seatOfUser("a"), "joined", 1),
        seat(seatOfUser("b"), "joined", 2),
        seat(seatOfUser("c"), "ringing", 0),
      ]),
    ];
    await t.calls.onGroupEvent({
      callId: "c1",
      from: "a",
      type: "group.seat",
      body: {
        call_id: CALL,
        seat_id: seatOfUser("b"),
        seat_secret: "2".repeat(64),
        media: "VIDEO",
        started_at_ms: 1_000,
        origin_call_id: "c1",
        r_hash: null,
        roster: [
          { seat_id: seatOfUser("a"), user_id: "a", device_id: "a-dev" },
          { seat_id: seatOfUser("b"), user_id: "b", device_id: "b-dev" },
          { seat_id: seatOfUser("c"), user_id: "c", device_id: null },
        ],
        adder_tier_cert: "cert-of-a",
      },
    });
    return t;
  }

  it("a state is reconciled while its history write hangs", async () => {
    const t = await inCall();
    // The database holds the next write for good.
    t.history.record.mockImplementation(() => new Promise<undefined>(() => {}));
    t.answers.heartbeat = [
      wire(3, [
        seat(seatOfUser("a"), "joined", 1),
        seat(seatOfUser("b"), "joined", 2),
        seat(seatOfUser("c"), "joined", 3),
      ]),
    ];
    t.ticks[0]!.onTick();
    await flush();
    expect(t.history.record).toHaveBeenCalledWith(expect.objectContaining({ version: 3 }));
    // MUTATION: the history write awaited in the turn — c's join is never reconciled.
    expect(t.calls.handler.heldParties().get("c")).toEqual({
      userId: "c",
      deviceId: null,
      joinSeq: 3,
    });
  });

  it("history rows land in state order when writes finish out of order", async () => {
    const t = await inCall();
    const landed: number[] = [];
    let releaseFirst: () => void = () => {};
    const firstHeld = new Promise<void>(r => (releaseFirst = r));
    t.history.record.mockImplementation(async (...args: unknown[]) => {
      const view = args[0] as { version: number };
      // The first write is slow; any later one would finish at once.
      if (view.version === 3) await firstHeld;
      landed.push(view.version);
      return undefined;
    });
    t.answers.heartbeat = [
      wire(3, [
        seat(seatOfUser("a"), "joined", 1),
        seat(seatOfUser("b"), "joined", 2),
        seat(seatOfUser("c"), "ringing", 0),
      ]),
      wire(4, [
        seat(seatOfUser("a"), "joined", 1),
        seat(seatOfUser("b"), "joined", 2),
        seat(seatOfUser("c"), "joined", 3),
      ]),
    ];
    t.ticks[0]!.onTick();
    await flush();
    t.ticks[0]!.onTick();
    await flush();
    // Both states applied; the second's row waits for the first's.
    expect(t.calls.handler.heldParties().get("c")?.joinSeq).toBe(3);
    expect(landed).toEqual([]);
    releaseFirst();
    await flush();
    // MUTATION: each write started on its own (`void`) — the newer row lands first, and the
    // older one overwrites it.
    expect(landed).toEqual([3, 4]);
  });

  it("a contact made inactive mid-call is refused at its next join", async () => {
    const t = await inCall();
    // c is still ringing, taken by the roster's judgement as an active contact.
    t.judge.isActiveContact.mockImplementation(async (u: string) => u !== "c" && u !== "stranger");
    // The contact record laid: c is no contact of this account any more.
    await t.calls.contactsChanged();
    t.answers.heartbeat = [
      wire(3, [
        seat(seatOfUser("a"), "joined", 1),
        seat(seatOfUser("b"), "joined", 2),
        seat(seatOfUser("c"), "joined", 3),
      ]),
    ];
    t.ticks[0]!.onTick();
    await flush();
    // MUTATION: the verdict kept — c's join is taken as a party with a pair.
    expect(t.calls.handler.heldParties().get("c")?.joinSeq ?? null).toBeNull();
    expect(t.sealed.filter(x => x.to === "c" && x.data.type === "call.mesh.offer")).toEqual([]);
  });

  it("beats every 15 s on the call's tick, and reconciles every answer", async () => {
    const t = await inCall();
    expect(t.ticks).toHaveLength(1);
    expect(t.ticks[0]!.ms).toBe(HEARTBEAT_MS);
    t.answers.heartbeat = [
      wire(3, [
        seat(seatOfUser("a"), "joined", 1),
        seat(seatOfUser("b"), "joined", 2),
        seat(seatOfUser("c"), "joined", 3),
      ]),
    ];
    t.ticks[0]!.onTick();
    await flush();
    expect(t.kit.seats.heartbeat).toHaveBeenCalledWith(CALL, seatOfUser("b"));
    expect(t.calls.handler.heldParties().get("c")).toEqual({
      userId: "c",
      deviceId: null,
      joinSeq: 3,
    });
  });

  it("a seat gone SILENT is taken again with its secret, and every pair offered anew", async () => {
    const t = await inCall();
    t.answers.heartbeat = [
      wire(3, [
        seat(seatOfUser("a"), "joined", 1),
        seat(seatOfUser("b"), "gone", 2, "SILENT"),
        seat(seatOfUser("c"), "ringing", 0),
      ]),
    ];
    t.answers.join = [
      wire(4, [
        seat(seatOfUser("a"), "joined", 1),
        seat(seatOfUser("b"), "joined", 4),
        seat(seatOfUser("c"), "ringing", 0),
      ]),
    ];
    t.ticks[0]!.onTick();
    await flush();
    expect(t.kit.seats.join).toHaveBeenLastCalledWith(CALL, {
      seatId: seatOfUser("b"),
      secret: "2".repeat(64),
    });
    expect(t.ended).toEqual([]);
    expect(t.sealed.map(s => [s.to, s.data.type, s.data.joinSeq])).toEqual([
      ["a", "call.mesh.offer", 4],
    ]);
  });

  it("a cap that cannot be reached past 20 s is given up for a fresh one", async () => {
    const t = await inCall();
    t.answers.heartbeat = [new DoorSocketError("unopened", "the socket failed")];
    t.answers.joinOnFreshCap = [
      wire(3, [
        seat(seatOfUser("a"), "joined", 1),
        seat(seatOfUser("b"), "joined", 3),
        seat(seatOfUser("c"), "ringing", 0),
      ]),
    ];
    t.advance(21_000);
    t.ticks[0]!.onTick();
    await flush();
    expect(t.kit.seats.joinOnFreshCap).toHaveBeenCalledTimes(1);
    expect(t.ended).toEqual([]);
  });

  it("a fresh-cap re-bind answered SEAT_TAKEN keeps the call; a refused beat then ends it", async () => {
    const t = await inCall();
    t.answers.heartbeat = [
      new DoorSocketError("unopened", "the socket failed"),
      new RpcError({ code: "SEAT_REFUSED" as never, message: "the seat is not this cap's" }),
    ];
    t.answers.joinOnFreshCap = [
      new RpcError({ code: "SEAT_TAKEN" as never, message: "the seat's binding still beats" }),
      new RpcError({ code: "SEAT_TAKEN" as never, message: "the seat's binding still beats" }),
    ];
    t.advance(21_000);
    t.ticks[0]!.onTick();
    await flush();
    expect(t.kit.seats.joinOnFreshCap).toHaveBeenCalledTimes(1);
    // MUTATION: ended at once — a live call ends as answered on another device.
    expect(t.ended).toEqual([]);
    // The bound cap's own beat is refused: the seat is someone else's now.
    t.ticks[0]!.onTick();
    await flush();
    expect(t.ended).toEqual([{ reason: CallEndReason.ANSWERED_ELSEWHERE, fromServer: true }]);
  });

  it("a call the server ends stops the rings this device sent", async () => {
    const t = await inCall();
    t.signaling.unsettledMeshRings.mockReturnValue(["d"]);
    // The server ended the call: it answers this device its own seat alone.
    t.answers.heartbeat = [
      wire(4, [seat(seatOfUser("b"), "gone", 2, "ENDED")], { ended: true, end_reason: "EMPTY" }),
    ];
    t.ticks[0]!.onTick();
    await flush();
    expect(t.ended).toEqual([{ reason: CallEndReason.REMOTE_HANGUP, fromServer: true }]);
    // MUTATION: the rings read from the last state's ringing seats — none, and d rings on.
    expect(t.signaling.cancelMeshRings).toHaveBeenCalledWith(CALL, ["d"]);
  });

  it("every reconciled state settles the rings whose seats ring no more", async () => {
    const t = await inCall();
    const E = seatOfUser("e");
    t.answers.heartbeat = [
      wire(3, [
        seat(seatOfUser("a"), "joined", 1),
        seat(seatOfUser("b"), "joined", 2),
        seat(seatOfUser("c"), "joined", 3),
        seat(seatOfUser("d"), "gone", 0, "DECLINED"),
        seat(E, "ringing", 0),
      ]),
      wire(4, [seat(seatOfUser("b"), "gone", 2, "ENDED")], { ended: true, end_reason: "EMPTY" }),
    ];
    t.ticks[0]!.onTick();
    await flush();
    // MUTATION: nothing settled — a person who answered is sent a ring end when this phone leaves.
    expect(t.signaling.settleMeshRings).toHaveBeenLastCalledWith(CALL, [
      seatOfUser("a"),
      seatOfUser("b"),
      seatOfUser("c"),
      seatOfUser("d"),
    ]);
    t.ticks[0]!.onTick();
    await flush();
    expect(t.signaling.settleMeshRings).toHaveBeenLastCalledWith(CALL, []);
  });

  it("a hang-up here ends the unsettled rings, and no others", async () => {
    const t = await inCall();
    t.answers.leave = [wire(3, [])];
    t.signaling.unsettledMeshRings.mockReturnValue([]);
    await t.calls.ended(t.current()!, {});
    expect(t.signaling.cancelMeshRings).not.toHaveBeenCalled();
  });

  it("the leave goes on the call's cap for an end made here, never for the server's", async () => {
    const t = await inCall();
    t.answers.leave = [wire(3, [])];
    t.signaling.unsettledMeshRings.mockReturnValue(["c"]);
    const call = t.current()!;
    await t.calls.ended(call, {});
    expect(t.kit.seats.leave).toHaveBeenCalledWith(CALL, seatOfUser("b"));
    // The ring this phone did not send is not its to end; one it sent is ended (its signaling knows).
    expect(t.signaling.cancelMeshRings).toHaveBeenCalledWith(CALL, ["c"]);
    expect(t.history.endOwnPart).toHaveBeenCalledWith(CALL, "LEFT");

    const s = await inCall();
    await s.calls.ended(s.current()!, { fromServer: true });
    expect(s.kit.seats.leave).not.toHaveBeenCalled();
  });

  it("a hang-up tells each joined party first, whatever the leave does", async () => {
    const t = await inCall();
    // A leave that never answers (the network went with the hang-up).
    t.kit.seats.leave.mockImplementationOnce(() => new Promise<never>(() => undefined));
    void t.calls.ended(t.current()!, {});
    await flush();
    expect(t.kit.seats.leave).toHaveBeenCalledWith(CALL, seatOfUser("b"));
    // MUTATION: the frame behind the leave — nobody hears it.
    // To the joined party under this phone's join; the one still ringing is no party.
    expect(t.sealed.filter(s => s.data.type === "group.leave")).toEqual([
      { to: "a", data: { type: "group.leave", joinSeq: 2 } },
    ]);

    const s = await inCall();
    await s.calls.ended(s.current()!, { fromServer: true });
    expect(s.sealed.filter(x => x.data.type === "group.leave")).toEqual([]);
  });

  it("a leave that did not reach the server is sent again; a refused or stale one is not", async () => {
    const t = await inCall();
    t.answers.leave = [new DoorSocketError("unopened", "the socket failed"), wire(4, [])];
    await t.calls.ended(t.current()!, {});
    expect(t.kit.seats.leave).toHaveBeenCalledTimes(1);
    // MUTATION: one try — the others wait for the server's silence window.
    await t.calls.retryOwedLeaves();
    expect(t.kit.seats.leave).toHaveBeenCalledTimes(2);
    // Answered: nothing owed any more.
    await t.calls.retryOwedLeaves();
    expect(t.kit.seats.leave).toHaveBeenCalledTimes(2);

    const r = await inCall();
    r.answers.leave = [
      new RpcError({ code: "SEAT_REFUSED" as never, message: "seat", retryable: false }),
    ];
    await r.calls.ended(r.current()!, {});
    await r.calls.retryOwedLeaves();
    // MUTATION: retried always — a refusal is the server's answer.
    expect(r.kit.seats.leave).toHaveBeenCalledTimes(1);

    const o = await inCall();
    o.answers.leave = [new DoorSocketError("unopened", "the socket failed")];
    await o.calls.ended(o.current()!, {});
    // Past the silence window and a reaper period: the seat is out anyway.
    o.advance(90_000 + 30_000 + 1);
    await o.calls.retryOwedLeaves();
    expect(o.kit.seats.leave).toHaveBeenCalledTimes(1);
  });

  it("a join answered after the call ended here leaves the seat it took", async () => {
    const t = await inCall();
    // A re-bind on its way while the call ends here.
    let answer!: () => void;
    t.kit.seats.join.mockImplementationOnce(async () => {
      await new Promise<void>(r => (answer = r));
      const { parseGroupCallState } = await import("@/calling/mesh/groupCallWire");
      return parseGroupCallState(
        wire(5, [seat(seatOfUser("a"), "joined", 1), seat(seatOfUser("b"), "joined", 4)]),
        "join",
      );
    });
    t.answers.heartbeat = [
      wire(4, [seat(seatOfUser("a"), "joined", 1), seat(seatOfUser("b"), "gone", 2, "SILENT")]),
    ];
    t.ticks[0]!.onTick();
    await flush();
    t.answers.leave = [wire(6, []), wire(6, [])];
    const host = (t.calls as unknown as { host: MeshCallsHost }).host;
    await host.endCallInternal(CallEndReason.REMOTE_HANGUP, { fromServer: true });
    answer();
    await flush();
    // MUTATION: returned as before — a joined seat nobody beats for 90 s.
    expect(t.kit.seats.leave).toHaveBeenCalledWith(CALL, seatOfUser("b"));
  });

  it("a party's leave is read at once: its pair goes, and the server's state takes it out", async () => {
    const t = await inCall();
    t.answers.heartbeat = [
      wire(3, [
        seat(seatOfUser("a"), "gone", 1, "LEFT"),
        seat(seatOfUser("b"), "joined", 2),
        seat(seatOfUser("c"), "ringing", 0),
      ]),
    ];
    t.calls.onPartyLeaving(CALL, "a", 1);
    expect(t.webrtc.closePeerConnection).toHaveBeenCalledWith("a");
    await flush();
    // Out of turn: no tick of the 15 s beat fired.
    expect(t.kit.seats.heartbeat).toHaveBeenCalledTimes(1);
    expect(t.calls.handler.heldParties().has("a")).toBe(false);
    expect(t.ended).toEqual([]);

    // Left alone with nobody ringing: the server ended the call, and so does this phone.
    const u = await inCall();
    u.answers.heartbeat = [
      wire(
        3,
        [
          seat(seatOfUser("a"), "gone", 1, "LEFT"),
          seat(seatOfUser("b"), "gone", 2, "ENDED"),
          seat(seatOfUser("c"), "gone", 0, "MISSED"),
        ],
        { ended: true, end_reason: "EMPTY" },
      ),
    ];
    u.calls.onPartyLeaving(CALL, "a", 1);
    await flush();
    expect(u.ended).toEqual([{ reason: CallEndReason.REMOTE_HANGUP, fromServer: true }]);
  });

  it("a party that said it left is out while its seat shows that join; a new join brings it back", async () => {
    const t = await inCall();
    // The server still holds the seat joined (the leave did not reach it yet).
    const stillJoined = wire(3, [
      seat(seatOfUser("a"), "joined", 1),
      seat(seatOfUser("b"), "joined", 2),
      seat(seatOfUser("c"), "joined", 3),
    ]);
    t.answers.heartbeat = [stillJoined, stillJoined];
    t.calls.onPartyLeaving(CALL, "a", 1);
    await flush();
    // MUTATION: the frame read as a wake only — a's tile says "Reconnecting…" for minutes.
    expect(t.calls.handler.heldParties().has("a")).toBe(false);
    expect(t.current()?.participants.has("a")).toBe(false);
    // c is still in the call: this phone stays.
    expect(t.ended).toEqual([]);
    // The next beat, still under join 1: a is not joined again.
    t.ticks[0]!.onTick();
    await flush();
    expect(t.calls.handler.heldParties().has("a")).toBe(false);
    // a joins again (a new join): a new stay, held again.
    t.answers.heartbeat = [
      wire(4, [
        seat(seatOfUser("a"), "joined", 5),
        seat(seatOfUser("b"), "joined", 2),
        seat(seatOfUser("c"), "joined", 3),
      ]),
    ];
    t.ticks[0]!.onTick();
    await flush();
    // MUTATION: the entry kept — a's new join is never taken.
    expect(t.calls.handler.heldParties().get("a")).toMatchObject({ joinSeq: 5 });
  });

  it("a party that said it left but stays joined past the bound is drawn with no name, never paired", async () => {
    const t = await inCall();
    const stays = wire(3, [
      seat(seatOfUser("a"), "joined", 1),
      seat(seatOfUser("b"), "joined", 2),
      seat(seatOfUser("c"), "joined", 3),
    ]);
    t.answers.heartbeat = [stays, stays, stays, stays];
    t.calls.onPartyLeaving(CALL, "a", 1);
    await flush();
    const tileA = `unnamed:${seatOfUser("a")}`;
    // Within the bound: out, as an honest leave the server has not heard yet.
    expect(t.current()?.participants.has(tileA)).toBe(false);
    t.ticks[0]!.onTick();
    await flush();
    t.ticks[0]!.onTick();
    await flush();
    // Two beats on and still joined under the join it left: someone in the call.
    // MUTATION: kept out of sight — a says "I left" to this phone alone and listens on.
    expect(t.current()?.participants.get(tileA)?.meshStatus).toBe("unnamed");
    expect(t.calls.handler.heldParties().has("a")).toBe(false);
    t.ticks[0]!.onTick();
    await flush();
    // Never paired again, never named.
    expect(t.sealed.filter(x => x.to === "a" && x.data.type !== "group.roster")).toEqual([]);
    expect(t.calls.handler.heldParties().has("a")).toBe(false);
  });

  it("an honest leave reaches the server before the bound: no tile at all", async () => {
    const t = await inCall();
    const left = wire(4, [
      seat(seatOfUser("a"), "gone", 1, "LEFT"),
      seat(seatOfUser("b"), "joined", 2),
      seat(seatOfUser("c"), "ringing", 0),
    ]);
    t.answers.heartbeat = [left, left, left];
    t.calls.onPartyLeaving(CALL, "a", 1);
    await flush();
    t.ticks[0]!.onTick();
    await flush();
    t.ticks[0]!.onTick();
    await flush();
    expect([...t.current()!.participants.keys()].filter(k => k.startsWith("unnamed:"))).toEqual([]);
  });

  it("a call left with only people this phone cannot show ends here, and leaves", async () => {
    const t = await inCall();
    const x = "e".repeat(32);
    t.answers.heartbeat = [
      wire(3, [
        seat(seatOfUser("a"), "joined", 1),
        seat(seatOfUser("b"), "joined", 2),
        seat(seatOfUser("c"), "gone", 0, "MISSED"),
        seat(x, "joined", 3),
      ]),
      wire(4, [
        seat(seatOfUser("a"), "gone", 1, "LEFT"),
        seat(seatOfUser("b"), "joined", 2),
        seat(seatOfUser("c"), "gone", 0, "MISSED"),
        seat(x, "joined", 3),
      ]),
    ];
    t.ticks[0]!.onTick();
    await flush();
    expect(t.ended).toEqual([]);
    t.answers.leave = [wire(5, [])];
    t.ticks[0]!.onTick();
    await flush();
    // MUTATION: kept — this phone sits in a call with someone it cannot see.
    expect(t.ended).toEqual([{ reason: CallEndReason.REMOTE_HANGUP, fromServer: undefined }]);
    expect(t.kit.seats.leave).toHaveBeenCalledWith(CALL, seatOfUser("b"));
  });

  it("the other one of two said it left while an invitee rings: the call is read, and this phone ends and leaves", async () => {
    const t = await inCall();
    // The server has not heard the leave: it still shows a joined, c ringing.
    const ringing = wire(3, [
      seat(seatOfUser("a"), "joined", 1),
      seat(seatOfUser("b"), "joined", 2),
      seat(seatOfUser("c"), "ringing", 0),
    ]);
    t.answers.heartbeat = [ringing, ringing];
    t.ticks[0]!.onTick();
    await flush();
    t.answers.leave = [wire(4, [])];
    t.calls.onPartyLeaving(CALL, "a", 1);
    await flush();
    // With only two joined the call is a 1:1 call: the other one leaving ends it, whoever rings.
    // MUTATION: the last-of-two rule dropped — this phone waits for a ring its sender stopped.
    expect(t.ended).toEqual([{ reason: CallEndReason.REMOTE_HANGUP, fromServer: undefined }]);
    expect(t.kit.seats.leave).toHaveBeenCalledWith(CALL, seatOfUser("b"));
  });

  it("with another one joined, a party's leave ends nothing while someone rings", async () => {
    const t = await inCall();
    const D = seatOfUser("d");
    await t.calls.onGroupEvent({
      callId: CALL,
      from: "a",
      type: "group.roster",
      body: { version: 3, seats: [{ seat_id: D, user_id: "d", device_id: null }] },
    });
    const three = wire(3, [
      seat(seatOfUser("a"), "joined", 1),
      seat(seatOfUser("b"), "joined", 2),
      seat(seatOfUser("c"), "joined", 3),
      seat(D, "ringing", 0),
    ]);
    t.answers.heartbeat = [three, three];
    t.ticks[0]!.onTick();
    await flush();
    t.calls.onPartyLeaving(CALL, "a", 1);
    await flush();
    expect(t.ended).toEqual([]);
  });

  it("left alone once the last other party said it left, this phone ends and leaves", async () => {
    const u = await inCall();
    const alone = wire(3, [
      seat(seatOfUser("a"), "joined", 1),
      seat(seatOfUser("b"), "joined", 2),
      seat(seatOfUser("c"), "gone", 0, "MISSED"),
    ]);
    u.answers.heartbeat = [alone, alone];
    u.ticks[0]!.onTick();
    await flush();
    u.answers.leave = [wire(4, [])];
    u.calls.onPartyLeaving(CALL, "a", 1);
    await flush();
    // MUTATION: no local end — this phone sits alone until the server's silence window.
    expect(u.ended).toEqual([{ reason: CallEndReason.REMOTE_HANGUP, fromServer: undefined }]);
    expect(u.kit.seats.leave).toHaveBeenCalledWith(CALL, seatOfUser("b"));
  });

  it("a party that added someone who answered, and left before this phone's next beat: the call is read first, and this phone stays with them", async () => {
    const t = await inCall();
    const D = "d".repeat(32);
    t.answers.heartbeat = [
      wire(3, [
        seat(seatOfUser("a"), "joined", 1),
        seat(seatOfUser("b"), "joined", 2),
        seat(seatOfUser("c"), "gone", 0, "MISSED"),
      ]),
    ];
    t.ticks[0]!.onTick();
    await flush();
    // a added d (its roster names d); d answered; a hung up — all inside one beat.
    await t.calls.onGroupEvent({
      callId: CALL,
      from: "a",
      type: "group.roster",
      body: { version: 4, seats: [{ seat_id: D, user_id: "d", device_id: null }] },
    });
    t.answers.heartbeat = [
      wire(6, [
        seat(seatOfUser("a"), "gone", 1, "LEFT"),
        seat(seatOfUser("b"), "joined", 2),
        seat(seatOfUser("c"), "gone", 0, "MISSED"),
        seat(D, "joined", 3),
      ]),
    ];
    t.calls.onPartyLeaving(CALL, "a", 1);
    await flush();
    // MUTATION: the end taken on the state held from before the word — this phone leaves, and
    // the call ends for d, who has just answered.
    expect(t.ended).toEqual([]);
    expect(t.kit.seats.leave).not.toHaveBeenCalled();
    expect(t.calls.handler.heldParties().has("a")).toBe(false);
    expect(t.calls.handler.heldParties().get("d")).toMatchObject({ joinSeq: 3 });
  });

  it("a beat already on its way when the word came does not end the call", async () => {
    const t = await inCall();
    const D = "d".repeat(32);
    await t.calls.onGroupEvent({
      callId: CALL,
      from: "a",
      type: "group.roster",
      body: { version: 4, seats: [{ seat_id: D, user_id: "d", device_id: null }] },
    });
    // The beat sent before the word answers the call from before the add.
    const before = wire(3, [
      seat(seatOfUser("a"), "joined", 1),
      seat(seatOfUser("b"), "joined", 2),
      seat(seatOfUser("c"), "gone", 0, "MISSED"),
    ]);
    const after = wire(6, [
      seat(seatOfUser("a"), "gone", 1, "LEFT"),
      seat(seatOfUser("b"), "joined", 2),
      seat(seatOfUser("c"), "gone", 0, "MISSED"),
      seat(D, "joined", 3),
    ]);
    t.answers.heartbeat = [before, after];
    const real = t.kit.seats.heartbeat.getMockImplementation()!;
    let open!: () => void;
    const gate = new Promise<void>(r => (open = r));
    t.kit.seats.heartbeat.mockImplementationOnce(async (...args: unknown[]) => {
      const answer = real(...(args as []));
      await gate;
      return answer;
    });
    t.ticks[0]!.onTick();
    await flush();
    t.calls.onPartyLeaving(CALL, "a", 1);
    open();
    await flush();
    await flush();
    // MUTATION: every word counted at an answer — the beat sent before the word reads as a
    // read after it, and the call ends on the state from before d's join.
    expect(t.ended).toEqual([]);
    expect(t.kit.seats.leave).not.toHaveBeenCalled();
  });

  it("a party whose device left its roster is dropped now: its pair, its tile, its seat", async () => {
    const t = await inCall();
    // a's device (a-dev, joined under 1) is removed from a's roster: CallSignaling refused it
    // (`deviceRemoved`) and hands the call the party.
    t.mesh()!.deviceRemoved("a", "a-dev");
    await t.calls.partyDeviceRemoved(CALL, "a");
    // MUTATION: the pair left open — the removed phone's media runs on.
    expect(t.webrtc.closePeerConnection).toHaveBeenCalledWith("a");
    expect(t.calls.handler.heldParties().has("a")).toBe(false);
    expect(t.current()?.participants.has("a")).toBe(false);
    // c still rings: the call goes on.
    expect(t.ended).toEqual([]);
    // The removed phone keeps its cap and beats on, and may re-bind its seat with its secret:
    // whatever the server says of that seat, it is nobody's here.
    t.answers.heartbeat = [
      wire(3, [
        seat(seatOfUser("a"), "joined", 4),
        seat(seatOfUser("b"), "joined", 2),
        seat(seatOfUser("c"), "ringing", 0),
      ]),
    ];
    t.ticks[0]!.onTick();
    await flush();
    // MUTATION: the seat reconciled — the removed device is a party again on its next beat.
    expect(t.calls.handler.heldParties().has("a")).toBe(false);
    expect(t.sealed.filter(x => x.to === "a")).toEqual([]);
    // Still live on the server: drawn with no name, never paired.
    // MUTATION: skipped — the removed device beats on, unseen.
    expect(t.current()?.participants.get(`unnamed:${seatOfUser("a")}`)?.meshStatus).toBe("unnamed");
    // Nothing is sealed to the removed device, even to a party of that person.
    expect(t.mesh()!.isRemoved("a", "a-dev")).toBe(true);
  });

  it("a removed device's handshake under a new join is dropped, never confirmed", async () => {
    const onUnannounced = jest.fn();
    const mesh = new MeshSignaling(
      CALL,
      new CallSessionStore(),
      () => ({}) as never,
      async () => undefined,
      onUnannounced,
    );
    await mesh.partyJoined({ userId: "a", deviceId: "a-dev", joinSeq: 1 });
    mesh.deviceRemoved("a", "a-dev");
    // The removed phone re-binds its seat (join 2) with its secret and offers again.
    const offer = toMeshEvent(CALL, 1, {
      type: "call.mesh.offer",
      joinSeq: 2,
      offerSeq: 1,
      sdp: "o",
    }) as unknown as Record<string, unknown>;
    expect(await mesh.receiveStranger("a", "a-dev", offer, new CallSessionStore())).toEqual([]);
    // MUTATION: the removed set left out of `admit` — the new join is asked of the server and,
    // confirmed, its offer answered.
    expect(onUnannounced).not.toHaveBeenCalled();
    // Another device of the same person is not refused.
    expect(await mesh.receiveStranger("a", "a-dev2", offer, new CallSessionStore())).toEqual([]);
    expect(onUnannounced).toHaveBeenCalledWith("a", 2);
  });

  it("a call left with nobody but this phone ends, by name", async () => {
    const t = await inCall();
    // c's ring is over first: a is the only party left.
    t.answers.heartbeat = [
      wire(3, [
        seat(seatOfUser("a"), "joined", 1),
        seat(seatOfUser("b"), "joined", 2),
        seat(seatOfUser("c"), "gone", 0, "MISSED"),
      ]),
    ];
    t.ticks[0]!.onTick();
    await flush();
    t.answers.leave = [wire(4, [])];
    t.mesh()!.deviceRemoved("a", "a-dev");
    await t.calls.partyDeviceRemoved(CALL, "a");
    // MUTATION: kept — this phone sits alone in a call its last party's removed device holds open.
    expect(t.ended).toEqual([{ reason: CallEndReason.PEER_DEVICE_REMOVED, fromServer: undefined }]);
  });

  it("a leave of a join this phone does not hold is dropped", async () => {
    const t = await inCall();
    t.calls.onPartyLeaving(CALL, "a", 7);
    await flush();
    expect(t.kit.seats.heartbeat).not.toHaveBeenCalled();
    expect(t.webrtc.closePeerConnection).not.toHaveBeenCalledWith("a");
  });

  it("a party answers a veto ask of the call it is in, to the asker alone", async () => {
    const t = await inCall();
    await t.calls.onGroupEvent({
      callId: CALL,
      from: "a",
      type: "group.veto-ask",
      body: {
        ask_id: "5".repeat(32),
        origin_call_id: "c1",
        invitees: ["d"],
        adder_tier_cert: "cert-of-a",
      },
    });
    expect(t.sealed.filter(s => s.data.type === "group.veto-answer")).toEqual([
      {
        to: "a",
        data: { type: "group.veto-answer", body: { ask_id: "5".repeat(32), ok: true } },
      },
    ]);
  });

  it("a veto ask of a call this phone is not live in is answered nothing", async () => {
    const t = await inCall();
    await t.calls.onGroupEvent({
      callId: "f".repeat(32),
      from: "a",
      type: "group.veto-ask",
      body: {
        ask_id: "6".repeat(32),
        origin_call_id: "c9",
        invitees: ["d"],
        adder_tier_cert: "cert-of-a",
      },
    });
    // MUTATION: answered whatever the call — an oracle on whom this account calls contacts.
    expect(t.sealed.filter(s => s.data.type === "group.veto-answer")).toEqual([]);
  });

  it("a person blocked mid-call is out of this phone's call at once: no pair, a tile with no name", async () => {
    const t = await inCall();
    t.answers.heartbeat = [
      wire(3, [
        seat(seatOfUser("a"), "joined", 1),
        seat(seatOfUser("b"), "joined", 2),
        seat(seatOfUser("c"), "ringing", 0),
      ]),
    ];
    t.ticks[0]!.onTick();
    await flush();
    t.judge.blockedEitherWay.mockImplementation(async (u: string) => u === "a");
    await t.calls.partyBlocked(CALL, "a");
    // MUTATION: only later adds refused — a keeps receiving this phone's media.
    expect(t.webrtc.closePeerConnection).toHaveBeenCalledWith("a");
    expect(t.calls.handler.heldParties().has("a")).toBe(false);
    expect(t.current()?.participants.get(`unnamed:${seatOfUser("a")}`)?.meshStatus).toBe("unnamed");
    // c still rings: the call goes on.
    expect(t.ended).toEqual([]);
  });

  it("a join is judged again: a person blocked since admission who joins is not a party", async () => {
    const t = await inCall();
    // The block, as every block reaches the call (`CallManager.endedByBlock`): its event.
    t.judge.blockedEitherWay.mockImplementation(async (u: string) => u === "c");
    t.calls.noteBlocked("c");
    t.answers.heartbeat = [
      wire(3, [
        seat(seatOfUser("a"), "joined", 1),
        seat(seatOfUser("b"), "joined", 2),
        seat(seatOfUser("c"), "joined", 3),
      ]),
    ];
    t.ticks[0]!.onTick();
    await flush();
    // MUTATION: the join taken as admitted — c is a party again.
    expect(t.calls.handler.heldParties().has("c")).toBe(false);
    expect(t.current()?.participants.get(`unnamed:${seatOfUser("c")}`)?.meshStatus).toBe("unnamed");
  });

  describe("every roster is judged seat by seat", () => {
    const rosterFrom = (from: string, seats: Array<[string, string]>): GroupCallEvent => ({
      callId: CALL,
      from,
      type: "group.roster",
      body: {
        version: 3,
        seats: seats.map(([seat_id, user_id]) => ({ seat_id, user_id, device_id: null })),
      },
    });
    const withSeat = (extra: string, state = "joined", joinSeq = 3) =>
      wire(3, [
        seat(seatOfUser("a"), "joined", 1),
        seat(seatOfUser("b"), "joined", 2),
        seat(seatOfUser("c"), "ringing", 0),
        seat(extra, state, joinSeq),
      ]);

    it("a roster naming a blocked person: no party, no tile, no ask for it at the next beat", async () => {
      const t = await inCall();
      const x = "e".repeat(32);
      t.answers.heartbeat = [withSeat(x), withSeat(x)];
      t.ticks[0]!.onTick();
      await flush();
      await t.calls.onGroupEvent(rosterFrom("a", [[x, "blocked"]]));
      // MUTATION: the judge skipped — the blocked person is a party here.
      expect(t.calls.handler.heldParties().has("blocked")).toBe(false);
      expect(t.current()?.participants.has("blocked")).toBe(false);
      // Not hidden either: its seat is a tile with no name and no pair.
      // MUTATION: shown nothing — the others talk with someone this phone cannot see.
      expect(t.current()?.participants.get(`unnamed:${x}`)?.meshStatus).toBe("unnamed");
      expect(t.sealed.filter(s => s.to === "blocked")).toEqual([]);
      const before = t.sealed.filter(s => s.data.type === "group.roster").length;
      t.ticks[0]!.onTick();
      await flush();
      // MUTATION: the seat left out of `out` — every beat asks for a roster about it.
      expect(t.sealed.filter(s => s.data.type === "group.roster").length).toBe(before);
    });

    it("a person who is no active contact is refused the same way", async () => {
      const t = await inCall();
      const x = "e".repeat(32);
      t.answers.heartbeat = [withSeat(x)];
      t.ticks[0]!.onTick();
      await flush();
      await t.calls.onGroupEvent(rosterFrom("a", [[x, "stranger"]]));
      expect(t.calls.handler.heldParties().has("stranger")).toBe(false);
      expect(t.judge.isActiveContact).toHaveBeenCalledWith("stranger");
    });

    it("a seat naming this account that is not this device's own is refused", async () => {
      const t = await inCall();
      const x = "e".repeat(32);
      t.answers.heartbeat = [withSeat(x)];
      t.ticks[0]!.onTick();
      await flush();
      await t.calls.onGroupEvent(rosterFrom("a", [[x, "b"]]));
      // MUTATION: accepted — this phone reconciles its own account as a party.
      expect(t.calls.handler.heldParties().has("b")).toBe(false);
      const sent = t.sealed.filter(s => s.data.type === "group.roster");
      for (const r of sent) {
        const seats = (r.data.body as { seats: Array<{ seat_id: string }> }).seats;
        expect(seats.map(s => s.seat_id)).not.toContain(x);
      }
    });

    it("a person admitted, then blocked, then named on a new seat: the first stay goes on", async () => {
      const t = await inCall();
      // c (ringing, admitted with the hand-over) is blocked mid-call, then added again elsewhere.
      t.judge.blockedEitherWay.mockImplementation(async (u: string) => u === "c");
      const x = "e".repeat(32);
      t.answers.heartbeat = [withSeat(x, "ringing", 0)];
      await t.calls.onGroupEvent(rosterFrom("a", [[x, "c"]]));
      t.ticks[0]!.onTick();
      await flush();
      // MUTATION: known seats judged again, new ones skipped — the old stay goes, the new comes.
      expect(t.calls.handler.heldParties().get("c")).toMatchObject({ joinSeq: null });
      expect(t.calls.handler.heldParties().size).toBe(2);
    });

    it("a refused seat is never on a roster this phone sends", async () => {
      const t = await inCall();
      const x = "e".repeat(32);
      t.answers.heartbeat = [withSeat(x)];
      await t.calls.onGroupEvent(rosterFrom("a", [[x, "blocked"]]));
      // A roster that lacks a seat this phone can name is answered: the refused one is not on it.
      const unknown = "f".repeat(32);
      t.answers.heartbeat = [withSeat(unknown, "ringing", 0)];
      t.ticks[0]!.onTick();
      await flush();
      const sent = t.sealed.filter(s => s.data.type === "group.roster");
      expect(sent.length).toBeGreaterThan(0);
      for (const r of sent) {
        const seats = (r.data.body as { seats: Array<{ seat_id: string }> }).seats;
        // MUTATION: sent — the others learn a person this phone keeps out.
        expect(seats.map(s => s.seat_id)).not.toContain(x);
      }
    });
  });

  describe("the roster: grown, sent before the ring, asked and answered by fact", () => {
    const D1 = "d".repeat(32);
    const D2 = "e".repeat(32);
    const base = [
      seat(seatOfUser("a"), "joined", 1),
      seat(seatOfUser("b"), "joined", 2),
      seat(seatOfUser("c"), "ringing", 0),
    ];
    const rosterOf = (from: string, seats: Array<[string, string]>): GroupCallEvent => ({
      callId: CALL,
      from,
      type: "group.roster",
      body: {
        version: 3,
        seats: seats.map(([seat_id, user_id]) => ({ seat_id, user_id, device_id: null })),
      },
    });
    /** a answers every veto ask b sends it. */
    function aAgrees(t: Awaited<ReturnType<typeof inCall>>) {
      const answered = new Set<unknown>();
      return setInterval(() => {
        for (const x of t.sealed) {
          if (x.data.type !== "group.veto-ask" || answered.has(x)) continue;
          answered.add(x);
          void t.calls.onGroupEvent({
            callId: CALL,
            from: "a",
            type: "group.veto-answer",
            body: { ask_id: (x.data.body as { ask_id: string }).ask_id, ok: true },
          });
        }
      }, 1);
    }
    const rosterSeats = (x: { data: Record<string, unknown> }) =>
      (x.data.body as { seats: Array<{ seat_id: string; user_id: string }> }).seats;

    /** d was in the call on D1 and left; b holds that history. */
    async function dLeft(t: Awaited<ReturnType<typeof inCall>>) {
      t.answers.heartbeat = [wire(3, [...base, seat(D1, "joined", 3)])];
      await t.calls.onGroupEvent(rosterOf("a", [[D1, "d"]]));
      t.ticks[0]!.onTick();
      await flush();
      t.answers.heartbeat = [wire(4, [...base, seat(D1, "gone", 3, "LEFT")])];
      t.ticks[0]!.onTick();
      await flush();
      expect(t.calls.handler.heldParties().has("d")).toBe(false);
    }

    it("an add to a group call writes nothing for its invitee until the server's answer rings them", async () => {
      const t = await inCall();
      // The add reaches the server only after the veto round, which aAgrees answers on a real
      // interval: wait for the server call itself, never a fixed number of flushes, or a slow
      // machine answers the add before it was asked and the add waits forever.
      let answerAdd!: () => void;
      const answered = new Promise<void>(r => (answerAdd = r));
      let addAsked!: () => void;
      const asked = new Promise<void>(r => (addAsked = r));
      t.kit.seats.add.mockImplementationOnce(async (...args: unknown[]) => {
        t.ops.push({ op: "add", args });
        const fresh = args[2] as Array<{ seatId: string }>;
        addAsked();
        await answered;
        const { parseGroupCallState } = await import("@/calling/mesh/groupCallWire");
        return parseGroupCallState(wire(3, [...base, seat(fresh[0]!.seatId, "ringing", 0)]), "add");
      });
      const agree = aAgrees(t);
      const adding = t.calls.add(t.current()!, ["d"]);
      await asked;
      // The "Adding…" tile is the screen's, from the running add: no participant for it.
      // MUTATION: an "adding" participant written into the call (the old path).
      expect(t.current()?.participants.has("d")).toBe(false);
      answerAdd();
      await adding;
      clearInterval(agree);
      expect(t.current()?.participants.get("d")?.meshStatus).toBe("ringing");
    });

    it("an add to a group call that fails leaves no participant for its invitee", async () => {
      const t = await inCall();
      t.answers.add = [new RpcError({ code: "SERVER_ERROR" as never, message: "boom" })];
      const agree = aAgrees(t);
      await expect(t.calls.add(t.current()!, ["d"])).rejects.toBeInstanceOf(RpcError);
      clearInterval(agree);
      expect(t.current()?.participants.has("d")).toBe(false);
    });

    it("a person added again: a stale roster in the ring window never takes the new seat out", async () => {
      const t = await inCall();
      await dLeft(t);
      // b adds d again; its new seat is D2. Inside the ring, a's stale roster names D1 for d.
      t.kit.seats.add.mockImplementationOnce(async (...args: unknown[]) => {
        t.ops.push({ op: "add", args });
        const fresh = args[2] as Array<{ seatId: string }>;
        const { parseGroupCallState } = await import("@/calling/mesh/groupCallWire");
        return parseGroupCallState(
          wire(5, [...base, seat(D1, "gone", 3, "LEFT"), seat(fresh[0]!.seatId, "ringing", 0)]),
          "add",
        );
      });
      let rosterBeforeRing = false;
      t.signaling.ringIntoMesh.mockImplementationOnce(async () => {
        rosterBeforeRing = t.sealed.some(x => x.data.type === "group.roster" && x.to === "a");
        await t.calls.onGroupEvent(rosterOf("a", [[D1, "d"]]));
        return 1;
      });
      const agree = aAgrees(t);
      const answer = await t.calls.add(t.current()!, ["d"]);
      clearInterval(agree);
      const d2 = (t.ops.find(o => o.op === "add")!.args[2] as Array<{ seatId: string }>)[0]!.seatId;
      expect(answer.rung).toEqual(["d"]);
      // MUTATION: the roster sent after the ring — no party could name the seat in the window.
      expect(rosterBeforeRing).toBe(true);
      // MUTATION: the delete loop back in the roster's merge — D1 takes D2 out, d is left.
      expect(t.calls.handler.heldParties().get("d")).toMatchObject({ joinSeq: null });
      // d joins on D2: held under that join, and every roster sent names D2, never D1.
      t.answers.heartbeat = [
        wire(6, [...base, seat(D1, "gone", 3, "LEFT"), seat(d2, "joined", 5)]),
      ];
      t.ticks[0]!.onTick();
      await flush();
      expect(t.calls.handler.heldParties().get("d")).toMatchObject({ joinSeq: 5 });
      for (const r of t.sealed.filter(x => x.data.type === "group.roster")) {
        expect(rosterSeats(r).map(x => x.seat_id)).not.toContain(D1);
      }
    });

    it("the wire roster holds the people in the call now: one seat each, none gone", async () => {
      const t = await inCall();
      await dLeft(t);
      const forced = t.sealed.filter(x => x.data.type === "group.roster");
      await t.calls.onGroupEvent(rosterOf("a", [[seatOfUser("a"), "a"]]));
      const sent = t.sealed.filter(x => x.data.type === "group.roster").slice(forced.length);
      expect(sent.length).toBe(1);
      // MUTATION: every roster entry sent — d's gone seat goes on the wire for ever.
      expect(
        rosterSeats(sent[0]!)
          .map(x => x.user_id)
          .sort(),
      ).toEqual(["a", "b", "c"]);
    });

    it("a party that asked and got no answer asks again at the next beat, never from a roster", async () => {
      const t = await inCall();
      const unknown = "f".repeat(32);
      t.answers.heartbeat = [
        wire(3, [...base, seat(unknown, "ringing", 0)]),
        wire(3, [...base, seat(unknown, "ringing", 0)]),
      ];
      const asks = () => t.sealed.filter(x => x.data.type === "group.roster").length;
      t.ticks[0]!.onTick();
      await flush();
      expect(asks()).toBe(1);
      // MUTATION: once per version — the second beat at the same version asks nothing.
      t.ticks[0]!.onTick();
      await flush();
      expect(asks()).toBe(2);
      // A roster that does not name the seat either, and lacks nothing of b's: no send.
      await t.calls.onGroupEvent(
        rosterOf("a", [
          [seatOfUser("a"), "a"],
          [seatOfUser("b"), "b"],
          [seatOfUser("c"), "c"],
        ]),
      );
      await flush();
      expect(asks()).toBe(2);
    });

    it("a roster that lacks a seat this phone can name is answered to its sender alone, once per version", async () => {
      const t = await inCall();
      t.answers.heartbeat = [wire(3, base), wire(4, base)];
      t.ticks[0]!.onTick();
      await flush();
      const before = t.sealed.length;
      // a's roster lacks c (ringing): answered to a alone, and not again at this version.
      for (let i = 0; i < 2; i++) {
        await t.calls.onGroupEvent(rosterOf("a", [[seatOfUser("a"), "a"]]));
        await flush();
      }
      const answers = () =>
        t.sealed
          .slice(before)
          .filter(x => x.data.type === "group.roster")
          .map(x => x.to);
      // MUTATION: broadcast — c is sent one; answered every time — see the next case.
      expect(answers()).toEqual(["a"]);
      // The call moved: what a lacks is owed again.
      t.ticks[0]!.onTick();
      await flush();
      await t.calls.onGroupEvent(rosterOf("a", [[seatOfUser("a"), "a"]]));
      await flush();
      expect(answers()).toEqual(["a", "a"]);
    });

    it("two phones that each refused someone do not answer each other for ever", async () => {
      const t = await inCall();
      const Y = "f".repeat(32);
      const X = "e".repeat(32);
      const both = wire(3, [...base, seat(Y, "joined", 3), seat(X, "joined", 4)]);
      t.answers.heartbeat = [both];
      // This phone names y; it refused x (blocked). a refused y, and names x.
      await t.calls.onGroupEvent(rosterOf("a", [[Y, "y"]]));
      t.judge.blockedEitherWay.mockImplementation(
        async (u: string) => u === "blocked" || u === "x",
      );
      t.ticks[0]!.onTick();
      await flush();
      const before = t.sealed.length;
      const fromA = rosterOf("a", [
        [seatOfUser("a"), "a"],
        [seatOfUser("b"), "b"],
        [seatOfUser("c"), "c"],
        [X, "x"],
      ]);
      // a's rosters keep lacking y (a refuses it), whatever this phone answers.
      for (let i = 0; i < 4; i++) {
        await t.calls.onGroupEvent(fromA);
        await flush();
      }
      // MUTATION: answered every time — a and this phone ping-pong without end.
      expect(
        t.sealed.slice(before).filter(x => x.data.type === "group.roster").length,
      ).toBeLessThanOrEqual(1);
    });

    it("a roster from a sender held as rung is not answered, and nothing throws", async () => {
      const t = await inCall();
      t.answers.heartbeat = [wire(3, base)];
      t.ticks[0]!.onTick();
      await flush();
      const before = t.sealed.length;
      // c rings here: it has no join to seal an answer to.
      await t.calls.onGroupEvent(rosterOf("c", [[seatOfUser("c"), "c"]]));
      await flush();
      expect(t.sealed.slice(before).filter(x => x.data.type === "group.roster")).toEqual([]);
    });
  });

  it("two states that come together are acted on one after the other: a party leaves once", async () => {
    const t = await inCall();
    const gone = wire(3, [
      seat(seatOfUser("a"), "joined", 1),
      seat(seatOfUser("b"), "joined", 2),
      seat(seatOfUser("c"), "gone", 0, "MISSED"),
    ]);
    t.answers.heartbeat = [gone, gone];
    const left = jest.spyOn(t.calls.handler, "partyLeft");
    t.ticks[0]!.onTick();
    t.ticks[0]!.onTick();
    await flush();
    await flush();
    // MUTATION: no turn — both reconciles read c held and leave it twice.
    expect(left).toHaveBeenCalledTimes(1);
  });

  it("a joined party with no pair for two beats is repaired, twice at most", async () => {
    const t = await inCall();
    const joined3 = wire(3, [
      seat(seatOfUser("a"), "joined", 1),
      seat(seatOfUser("b"), "joined", 2),
      seat(seatOfUser("c"), "joined", 3),
    ]);
    t.answers.heartbeat = Array.from({ length: 6 }, () => joined3);
    const asks = () =>
      t.sealed.filter(x => x.to === "c" && x.data.type === "call.mesh.renegotiate").length;
    const counts: number[] = [];
    for (let i = 0; i < 6; i++) {
      t.ticks[0]!.onTick();
      await flush();
      counts.push(asks());
    }
    // c joined after this phone: it is c's to offer; this phone asks at every second beat.
    // MUTATION: no bound — a third ask at the sixth beat; no repair — none at all.
    expect(counts).toEqual([0, 1, 1, 2, 2, 2]);
  });

  it("a later joiner repairs a lost pair by offering afresh", async () => {
    const t = await inCall();
    const state = wire(3, [
      seat(seatOfUser("a"), "joined", 1),
      seat(seatOfUser("b"), "joined", 2),
      seat(seatOfUser("c"), "ringing", 0),
    ]);
    t.answers.heartbeat = [state, state];
    // The 1:1 pair with a was lost; a joined before this phone.
    (t.calls.handler as unknown as { onPairLost(u: string, why: string): void }).onPairLost(
      "a",
      "connect_timeout",
    );
    for (let i = 0; i < 2; i++) {
      t.ticks[0]!.onTick();
      await flush();
    }
    expect(t.sealed.filter(x => x.to === "a" && x.data.type === "call.mesh.offer")).toEqual([
      { to: "a", data: expect.objectContaining({ type: "call.mesh.offer", joinSeq: 2 }) },
    ]);
  });

  describe("the host removes someone", () => {
    const D = seatOfUser("d");
    /** b holds the host seat here; a, c and d joined. */
    async function hostInCall(host: string | null = seatOfUser("b"), withD = true) {
      const t = await inCall();
      const seats = [
        seat(seatOfUser("a"), "joined", 1),
        seat(seatOfUser("b"), "joined", 2),
        seat(seatOfUser("c"), "joined", 3),
        ...(withD ? [seat(D, "joined", 4)] : []),
      ];
      t.answers.heartbeat = [wire(3, seats, host ? { host_seat_id: host } : {})];
      if (withD) {
        await t.calls.onGroupEvent({
          callId: CALL,
          from: "a",
          type: "group.roster",
          body: { version: 3, seats: [{ seat_id: D, user_id: "d", device_id: null }] },
        });
      }
      t.ticks[0]!.onTick();
      await flush();
      return t;
    }

    it("is offered on the host seat alone, for a joined party, when the call goes on without them", async () => {
      const t = await hostInCall();
      expect(t.calls.removable(t.current()!).sort()).toEqual(["a", "c", "d"]);
      // MUTATION: offered to every party — a phone that is not the host shows a refused control.
      const n = await hostInCall(seatOfUser("a"));
      expect(n.calls.removable(n.current()!)).toEqual([]);
      const none = await hostInCall(null);
      expect(none.calls.removable(none.current()!)).toEqual([]);
      // Three joined, nobody ringing: removing one leaves two — still a call. With two
      // joined and nobody ringing, removing the other ends it: not offered.
      const three = await hostInCall(seatOfUser("b"), false);
      expect(three.calls.removable(three.current()!).sort()).toEqual(["a", "c"]);
      const two = await inCall();
      two.answers.heartbeat = [
        wire(
          3,
          [
            seat(seatOfUser("a"), "joined", 1),
            seat(seatOfUser("b"), "joined", 2),
            seat(seatOfUser("c"), "gone", 0, "MISSED"),
          ],
          { host_seat_id: seatOfUser("b") },
        ),
      ];
      two.ticks[0]!.onTick();
      await flush();
      // MUTATION: offered when it ends the call.
      expect(two.calls.removable(two.current()!)).toEqual([]);
      // Two joined and someone ringing: removing the other one ends the call for everyone.
      const ringing = await inCall();
      ringing.answers.heartbeat = [
        wire(
          3,
          [
            seat(seatOfUser("a"), "joined", 1),
            seat(seatOfUser("b"), "joined", 2),
            seat(seatOfUser("c"), "ringing", 0),
          ],
          { host_seat_id: seatOfUser("b") },
        ),
      ];
      ringing.ticks[0]!.onTick();
      await flush();
      // MUTATION: "and nobody ringing" put back — Remove offered, and using it ends the call.
      expect(ringing.calls.removable(ringing.current()!)).toEqual([]);
    });

    it("removes on the server, wakes every joined party, the removed one too, then drops them here", async () => {
      const t = await hostInCall();
      const removed = wire(
        4,
        [
          seat(seatOfUser("a"), "joined", 1),
          seat(seatOfUser("b"), "joined", 2),
          seat(seatOfUser("c"), "joined", 3),
          { seat_id: D, state: "gone", left_reason: "LEFT", join_seq: 4, removed: true },
        ],
        { host_seat_id: seatOfUser("b") },
      );
      t.kit.seats.remove = jest.fn(async () => {
        const { parseGroupCallState } = await import("@/calling/mesh/groupCallWire");
        return parseGroupCallState(removed, "remove");
      });
      await t.calls.remove(t.current()!, "d");
      expect(t.kit.seats.remove).toHaveBeenCalledWith(
        CALL,
        { seatId: seatOfUser("b"), secret: "2".repeat(64) },
        D,
      );
      // MUTATION: the wake left out — the others learn it at their next beat.
      expect(
        t.sealed
          .filter(x => x.data.type === "group.changed")
          .map(x => x.to)
          .sort(),
      ).toEqual(["a", "c", "d"]);
      expect(t.calls.handler.heldParties().has("d")).toBe(false);
      expect(t.current()?.participants.has("d")).toBe(false);
      // d's seat is out of this phone's call for good: its beats bring nothing back.
      t.answers.heartbeat = [removed];
      t.ticks[0]!.onTick();
      await flush();
      expect(t.calls.handler.heldParties().has("d")).toBe(false);
    });

    it("the host's screen never waits for a slow wake; the removed party is still sent one", async () => {
      const t = await hostInCall();
      const removed = wire(
        4,
        [
          seat(seatOfUser("a"), "joined", 1),
          seat(seatOfUser("b"), "joined", 2),
          seat(seatOfUser("c"), "joined", 3),
          { seat_id: D, state: "gone", left_reason: "LEFT", join_seq: 4, removed: true },
        ],
        { host_seat_id: seatOfUser("b") },
      );
      t.kit.seats.remove = jest.fn(async () => {
        const { parseGroupCallState } = await import("@/calling/mesh/groupCallWire");
        return parseGroupCallState(removed, "remove");
      });
      // Every delivery hangs (a slow network to each party).
      const delivering: string[] = [];
      (t.mesh() as unknown as { deliver: (to: string) => Promise<void> }).deliver = to => {
        delivering.push(to);
        return new Promise<void>(() => undefined);
      };
      // MUTATION: the state applied after the wakes — this never resolves.
      await t.calls.remove(t.current()!, "d");
      expect(t.calls.handler.heldParties().has("d")).toBe(false);
      await flush();
      expect(delivering.sort()).toEqual(["a", "c", "d"]);
    });

    it("a flood of change frames leaves the leave frames their own beats", async () => {
      const t = await hostInCall();
      const same = wire(
        3,
        [
          seat(seatOfUser("a"), "joined", 1),
          seat(seatOfUser("b"), "joined", 2),
          seat(seatOfUser("c"), "joined", 3),
          seat(D, "joined", 4),
        ],
        { host_seat_id: seatOfUser("b") },
      );
      t.answers.heartbeat = Array.from({ length: 80 }, () => same);
      for (let i = 0; i < 70; i++) t.calls.onCallChanged(CALL);
      await flush();
      const before = t.kit.seats.heartbeat.mock.calls.length;
      t.calls.onPartyLeaving(CALL, "a", 1);
      await flush();
      await flush();
      // MUTATION: one budget — the change frames spent the leave's beat.
      expect(t.kit.seats.heartbeat.mock.calls.length).toBe(before + 1);
    });

    it("a change frame reads the call at once and removes nobody by itself; past the bound, nothing", async () => {
      const t = await hostInCall();
      const before = t.kit.seats.heartbeat.mock.calls.length;
      const same = wire(
        3,
        [
          seat(seatOfUser("a"), "joined", 1),
          seat(seatOfUser("b"), "joined", 2),
          seat(seatOfUser("c"), "joined", 3),
          seat(D, "joined", 4),
        ],
        { host_seat_id: seatOfUser("b") },
      );
      t.answers.heartbeat = Array.from({ length: 70 }, () => same);
      t.calls.onCallChanged(CALL);
      await flush();
      expect(t.kit.seats.heartbeat.mock.calls.length).toBe(before + 1);
      // MUTATION: acted on the frame's word — the party is taken out with nothing from the server.
      expect(t.calls.handler.heldParties().has("d")).toBe(true);
      for (let i = 0; i < 70; i++) t.calls.onCallChanged(CALL);
      await flush();
      // MUTATION: no bound — a flood of wakes spends the seat's ops.
      expect(t.kit.seats.heartbeat.mock.calls.length).toBe(before + 60);
    });

    describe("only the host adds a removed person back", () => {
      const D2 = "f".repeat(32);
      /** d is removed in a call whose host seat is `host`; c, d joined before. */
      async function removedD(host: string) {
        const t = await hostInCall(host);
        t.answers.heartbeat = [
          wire(
            4,
            [
              seat(seatOfUser("a"), "joined", 1),
              seat(seatOfUser("b"), "joined", 2),
              seat(seatOfUser("c"), "joined", 3),
              { seat_id: D, state: "gone", left_reason: "LEFT", join_seq: 4, removed: true },
            ],
            { host_seat_id: host },
          ),
        ];
        t.ticks[0]!.onTick();
        await flush();
        expect(t.calls.handler.heldParties().has("d")).toBe(false);
        return t;
      }
      const withD2 = (host: string) =>
        wire(
          5,
          [
            seat(seatOfUser("a"), "joined", 1),
            seat(seatOfUser("b"), "joined", 2),
            seat(seatOfUser("c"), "joined", 3),
            { seat_id: D, state: "gone", left_reason: "LEFT", join_seq: 4, removed: true },
            seat(D2, "ringing", 0),
          ],
          { host_seat_id: host },
        );
      const naming = (from: string): GroupCallEvent => ({
        callId: CALL,
        from,
        type: "group.roster",
        body: { version: 5, seats: [{ seat_id: D2, user_id: "d", device_id: null }] },
      });

      it("a roster from a party that is not the host naming them is refused: a tile with no name", async () => {
        const t = await removedD(seatOfUser("c"));
        t.answers.heartbeat = [withD2(seatOfUser("c"))];
        await t.calls.onGroupEvent(naming("a"));
        t.ticks[0]!.onTick();
        await flush();
        // MUTATION: admitted — a modified party brings back the person the host removed.
        expect(t.calls.handler.heldParties().has("d")).toBe(false);
        expect(t.current()?.participants.get(`unnamed:${D2}`)?.meshStatus).toBe("unnamed");
      });

      it("the same roster from the host is taken: they ring again", async () => {
        const t = await removedD(seatOfUser("a"));
        t.answers.heartbeat = [withD2(seatOfUser("a"))];
        await t.calls.onGroupEvent(naming("a"));
        t.ticks[0]!.onTick();
        await flush();
        expect(t.calls.handler.heldParties().get("d")).toMatchObject({ joinSeq: null });
        expect(t.current()?.participants.get("d")?.meshStatus).toBe("ringing");
      });

      it("this phone adds them back only from the host seat; elsewhere nothing is sent", async () => {
        const n = await removedD(seatOfUser("a"));
        // MUTATION: let through — a non-host's add rings the person the host removed.
        await expect(n.calls.add(n.current()!, ["d"])).rejects.toBeInstanceOf(CallAddRefusedError);
        expect(n.kit.seats.add).not.toHaveBeenCalled();
        expect(await n.calls.addable(n.current()!)).not.toContain("d");
        const h = await removedD(seatOfUser("b"));
        expect(await h.calls.addable(h.current()!)).toContain("d");
      });

      it("a veto ask naming them is answered no unless the host asks", async () => {
        const ask = (from: string): GroupCallEvent => ({
          callId: CALL,
          from,
          type: "group.veto-ask",
          body: {
            ask_id: "5".repeat(32),
            origin_call_id: "c1",
            invitees: ["d"],
            adder_tier_cert: `cert-of-${from}`,
          },
        });
        const answers = (t: Awaited<ReturnType<typeof removedD>>) =>
          t.sealed
            .filter(x => x.data.type === "group.veto-answer")
            .map(x => (x.data.body as { ok: boolean }).ok);
        const n = await removedD(seatOfUser("a"));
        await n.calls.onGroupEvent(ask("c"));
        // MUTATION: asked as any add — the person the host removed is let back by a non-host.
        expect(answers(n)).toEqual([false]);
        const h = await removedD(seatOfUser("a"));
        await h.calls.onGroupEvent(ask("a"));
        expect(answers(h)).toEqual([true]);
      });
    });

    it("a removed phone coming back on a fresh cap is told it was removed", async () => {
      const t = await inCall();
      t.answers.heartbeat = [new DoorSocketError("unopened", "the socket failed")];
      t.answers.joinOnFreshCap = [
        new RpcError({
          code: "CONFLICT" as never,
          message: "seat_gone",
          retryable: false,
          details: {
            reason: "seat_gone",
            state: wire(5, [
              {
                seat_id: seatOfUser("b"),
                state: "gone",
                left_reason: "LEFT",
                join_seq: 2,
                removed: true,
              },
            ]),
          },
        }),
      ];
      t.advance(21_000);
      t.ticks[0]!.onTick();
      await flush();
      // MUTATION: read as a seat gone — "Didn't answer" for a person the host removed.
      expect(t.ended).toEqual([{ reason: CallEndReason.REMOVED_FROM_CALL, fromServer: true }]);
    });
  });

  it("a seat the roster does not name asks for the rosters; a roster that names it rings its tile", async () => {
    const t = await inCall();
    const unknown = "d".repeat(32);
    t.answers.heartbeat = [
      wire(3, [
        seat(seatOfUser("a"), "joined", 1),
        seat(seatOfUser("b"), "joined", 2),
        seat(seatOfUser("c"), "ringing", 0),
        seat(unknown, "ringing", 0),
      ]),
    ];
    t.ticks[0]!.onTick();
    await flush();
    const rosters = t.sealed.filter(s => s.data.type === "group.roster");
    expect(rosters.map(r => r.to)).toEqual(["a"]);
    // Until it is named, someone is in the call on it: a tile with no name.
    expect(t.current()?.participants.get(`unnamed:${unknown}`)?.meshStatus).toBe("unnamed");
    await t.calls.onGroupEvent({
      callId: CALL,
      from: "a",
      type: "group.roster",
      body: {
        version: 3,
        seats: [{ seat_id: unknown, user_id: "d", device_id: null }],
      },
    });
    expect(t.calls.handler.heldParties().get("d")).toEqual({
      userId: "d",
      deviceId: null,
      joinSeq: null,
    });
    // Named now: the tile with no name goes, d's own is there.
    expect(t.current()?.participants.has(`unnamed:${unknown}`)).toBe(false);
    expect(t.current()?.participants.get("d")?.meshStatus).toBe("ringing");
  });
});

describe("the way to media waits on no check but the seat's own", () => {
  const judgeReads = (t: ReturnType<typeof setup>) =>
    t.judge.isActiveContact.mock.calls.length + t.judge.blockedEitherWay.mock.calls.length;
  const ringOf = (): GroupCallRing => ({
    callId: CALL,
    from: "a",
    fromDeviceId: "a-dev",
    conversationId: "dm-ac",
    body: {
      call_id: CALL,
      seat_id: seatOfUser("c"),
      seat_secret: "3".repeat(64),
      media: "AUDIO",
      started_at_ms: Date.now(),
      origin_call_id: null,
      r_hash: "4".repeat(64),
      roster: [
        { seat_id: seatOfUser("a"), user_id: "a", device_id: "a-dev" },
        { seat_id: seatOfUser("b"), user_id: "b", device_id: "b-dev" },
        { seat_id: seatOfUser("c"), user_id: "c", device_id: null },
      ],
      adder_tier_cert: "cert-of-a",
    },
  });
  const joinedAll = () =>
    wire(4, [
      seat(seatOfUser("a"), "joined", 1),
      seat(seatOfUser("b"), "joined", 2),
      seat(seatOfUser("c"), "joined", 3),
    ]);

  it("an invitee's answer pairs from the ring's judgement: nothing is read again", async () => {
    const t = setup("c", { idle: true });
    t.answers.join = [joinedAll()];
    await t.calls.onRing(ringOf());
    const judged = judgeReads(t);
    expect(judged).toBeGreaterThan(0);
    await t.calls.accept(t.current()!);
    // MUTATION: each seat of the ring's roster judged again at the join — the offers wait.
    expect(judgeReads(t)).toBe(judged);
    expect(t.sealed.filter(x => x.data.type === "call.mesh.offer").map(x => x.to)).toEqual([
      "a",
      "b",
    ]);
  });

  it("a person blocked between the ring and the answer is never paired", async () => {
    const t = setup("c", { idle: true });
    t.answers.join = [joinedAll()];
    await t.calls.onRing(ringOf());
    // The block's event (`CallManager.endedByBlock`), while the ring still rings.
    t.calls.noteBlocked("b");
    await t.calls.accept(t.current()!);
    // MUTATION: the ring's judgement kept over the block — b gets this phone's offer.
    expect(t.sealed.filter(x => x.data.type === "call.mesh.offer").map(x => x.to)).toEqual(["a"]);
    expect(t.calls.handler.heldParties().has("b")).toBe(false);
  });

  it("a join in the call pairs from the call's judgement: nothing is read again", async () => {
    const t = setup("b");
    t.answers.join = [
      wire(2, [
        seat(seatOfUser("a"), "joined", 1),
        seat(seatOfUser("b"), "joined", 2),
        seat(seatOfUser("c"), "ringing", 0),
      ]),
    ];
    await t.calls.onGroupEvent({
      callId: "c1",
      from: "a",
      type: "group.seat",
      body: {
        call_id: CALL,
        seat_id: seatOfUser("b"),
        seat_secret: "2".repeat(64),
        media: "VIDEO",
        started_at_ms: 1_000,
        origin_call_id: "c1",
        r_hash: null,
        roster: [
          { seat_id: seatOfUser("a"), user_id: "a", device_id: "a-dev" },
          { seat_id: seatOfUser("b"), user_id: "b", device_id: "b-dev" },
          { seat_id: seatOfUser("c"), user_id: "c", device_id: null },
        ],
        adder_tier_cert: "cert-of-a",
      },
    });
    const judged = judgeReads(t);
    t.answers.heartbeat = [joinedAll()];
    t.ticks[0]!.onTick();
    await flush();
    // MUTATION: the join judged from the database — the pair waits on the read.
    expect(judgeReads(t)).toBe(judged);
    expect(t.calls.handler.heldParties().get("c")).toMatchObject({ joinSeq: 3 });
  });

  it("a refused 1:1 peer is sent no veto ask, and learns no invitee's name", async () => {
    const t = setup();
    t.judge.blockedEitherWay.mockImplementation(async (u: string) => u === "b");
    const asked: Array<{ type: string; body: Record<string, unknown> }> = [];
    t.setOnOrigin((type, body) => asked.push({ type, body }));
    // MUTATION: the ask sent before the check — b is told that c is being added.
    await expect(t.calls.add(t.current()!, ["c"])).rejects.toBeInstanceOf(CallAddRefusedError);
    expect(asked).toEqual([]);
    expect(t.sealed).toEqual([]);
    expect(t.ops.filter(o => o.op === "create")).toEqual([]);
  });

  it("the adder rings without waiting for its roster to be carried", async () => {
    const t = setup("b");
    t.answers.join = [
      wire(2, [seat(seatOfUser("a"), "joined", 1), seat(seatOfUser("b"), "joined", 2)]),
    ];
    await t.calls.onGroupEvent({
      callId: "c1",
      from: "a",
      type: "group.seat",
      body: {
        call_id: CALL,
        seat_id: seatOfUser("b"),
        seat_secret: "2".repeat(64),
        media: "VIDEO",
        started_at_ms: 1_000,
        origin_call_id: "c1",
        r_hash: null,
        roster: [
          { seat_id: seatOfUser("a"), user_id: "a", device_id: "a-dev" },
          { seat_id: seatOfUser("b"), user_id: "b", device_id: "b-dev" },
        ],
        adder_tier_cert: "cert-of-a",
      },
    });
    const agree = setInterval(() => {
      for (const x of t.sealed) {
        if (x.data.type !== "group.veto-ask" || (x as { answered?: true }).answered) continue;
        (x as { answered?: true }).answered = true;
        void t.calls.onGroupEvent({
          callId: CALL,
          from: "a",
          type: "group.veto-answer",
          body: { ask_id: (x.data.body as { ask_id: string }).ask_id, ok: true },
        });
      }
    }, 1);
    t.answers.add = [
      wire(3, [
        seat(seatOfUser("a"), "joined", 1),
        seat(seatOfUser("b"), "joined", 2),
        seat(seatOfUser("d"), "ringing", 0),
      ]),
    ];
    let carry: () => void = () => undefined;
    t.hold.roster = new Promise<void>(r => {
      carry = r;
    });
    // MUTATION: the roster awaited — the ring leaves only once its relay is done.
    const answer = await t.calls.add(t.current()!, ["d"]);
    clearInterval(agree);
    expect(answer.rung).toEqual(["d"]);
    expect(t.signaling.ringIntoMesh).toHaveBeenCalled();
    expect(t.sealed.some(x => x.data.type === "group.roster")).toBe(false);
    t.hold.roster = null;
    carry();
    await flush();
    expect(t.sealed.some(x => x.data.type === "group.roster" && x.to === "a")).toBe(true);
  });
});
