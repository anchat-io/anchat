/**
 * Nobody receives a party's media without being shown to that party: at every step of a
 * seeded random sequence of what a group call can bring — states the server answers, rosters
 * true and forged, leave frames honest and not, offers, lost pairs, a device removed, a block,
 * a change frame — every pair this phone holds is a party it holds, and every party it holds
 * joined has a tile. A live seat it will not pair with is drawn with no name.
 *
 * Then the intruder's cases, one by one: a party that says "I left" to this phone alone and
 * keeps beating, a device-removed seat still beating, a forged roster naming someone blocked,
 * and a removed person added back by a modified party with no veto.
 *
 * The REAL MeshCalls, MeshCallHandler, MeshSignaling and MeshPairs, over a scripted seat server
 * and a fake WebRTC whose connections exist.
 *
 * MUTATIONS (each fails a named case, on a Jest-mapped copy):
 *   - the held-party guard in offerTo / onOffer removed        → "holds the invariant over random sequences"
 *   - a said-left seat past the bound kept out of sight         → "a party says I left to this phone alone and keeps beating"
 *   - a device-removed seat skipped                             → "a device removed from its roster beats on"
 *   - the roster's judge skipped                                → "a forged roster names someone blocked"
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

import { MeshCalls, type MeshCallsHost } from "@/calling/managers/meshCalls";
import { WebRTCManager } from "@/calling/managers/WebRTCManager";
import { MeshSignaling } from "@/calling/mesh/MeshSignaling";
import { CallSessionStore } from "@/core/use-cases/calls/callSessions";
import { clearMeshDeclines } from "@/calling/mesh/meshDeclines";
import type { GroupCallEvent } from "@/calling/managers/CallSignaling";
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

/** A WebRTC fake whose peer connections exist: offers open pairs, answers are made. */
function fakeWebRTC() {
  const pcs = new Map<string, { signalingState: string; remoteDescription: unknown }>();
  return {
    pcs,
    on: () => undefined,
    removeAllListeners: () => undefined,
    createPeerConnection: jest.fn(async (peerId: string) => {
      pcs.set(peerId, { signalingState: "stable", remoteDescription: null });
    }),
    closePeerConnection: jest.fn((peerId: string) => {
      pcs.delete(peerId);
    }),
    getPeerConnection: (peerId: string) => pcs.get(peerId),
    createOffer: jest.fn(async (peerId: string) => {
      const pc = pcs.get(peerId);
      if (pc) pc.signalingState = "have-local-offer";
      return { type: "offer", sdp: "o" };
    }),
    handleRemoteOffer: jest.fn(async (peerId: string) => {
      const pc = pcs.get(peerId);
      if (pc) pc.remoteDescription = {};
      return { type: "answer", sdp: "a" };
    }),
    handleRemoteAnswer: jest.fn(async () => true),
    addIceCandidate: jest.fn(async () => undefined),
    renegotiate: jest.fn(async () => ({ type: "offer", sdp: "r" })),
    attemptIceRestart: jest.fn(async () => ({ type: "offer", sdp: "i" })),
    canAttemptIceRestart: () => true,
    rollbackNegotiation: jest.fn(async () => undefined),
    resetIceRestartAttempts: () => undefined,
    applyVideoSenderPolicy: async () => undefined,
    sendingKinds: () => ["audio"],
    ensureReceiving: () => false,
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
  };
}

const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r));
};

/** This phone (b), the origin peer, in a call with a (joined 1) and c (ringing). */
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
  // The 1:1 connection with a, taken over as the call's first pair.
  t.webrtc.pcs.set("a", { signalingState: "stable", remoteDescription: {} });
  return t;
}
type T = Awaited<ReturnType<typeof inCall>>;

/**
 * The invariant: every pair is a party held here and has a tile; every party held joined has
 * a tile. (A stranger's handshake is held as rung, with no pair and no tile, until the server
 * confirms its join: it receives nothing meanwhile.)
 */
function audience(t: T): string[] {
  const call = t.current();
  if (!call?.mesh) return [];
  const pairs = (
    t.calls.handler as unknown as { pairs: { all(): Array<{ userId: string }> } }
  ).pairs
    .all()
    .map(p => p.userId);
  const held = t.calls.handler.heldParties();
  const broken: string[] = [];
  for (const p of pairs) {
    if (!held.has(p)) broken.push(`pair ${p} not held`);
    if (!call.participants.has(p)) broken.push(`pair ${p} with no tile`);
    if (!t.webrtc.pcs.has(p)) broken.push(`pair ${p} with no connection`);
  }
  for (const [u, party] of held) {
    if (party.joinSeq !== null && !call.participants.has(u)) broken.push(`${u} joined, no tile`);
  }
  // Every connection is a pair's: nothing is sent to anyone else.
  for (const peer of t.webrtc.pcs.keys()) {
    if (!pairs.includes(peer)) broken.push(`connection ${peer} with no pair`);
  }
  return broken;
}

/** A small seeded generator (mulberry32). */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

const PEOPLE = ["a", "c", "d", "blocked", "stranger"];
const offer = (from: string, joinSeq: number, offerSeq: number) => ({
  from,
  data: {
    type: "call.mesh.offer",
    callId: CALL,
    senderId: from,
    joinSeq,
    offerSeq,
    sdp: JSON.stringify({ type: "offer", sdp: "x" }),
  },
});
const rosterFrom = (from: string, seats: Array<[string, string]>): GroupCallEvent => ({
  callId: CALL,
  from,
  type: "group.roster",
  body: {
    version: 3,
    seats: seats.map(([seat_id, user_id]) => ({ seat_id, user_id, device_id: null })),
  },
});

describe("pairs ⊆ held ⊆ participants", () => {
  it("holds the invariant over random sequences", async () => {
    for (let s = 1; s <= 40; s++) {
      const r = rng(s);
      const pick = <X>(xs: readonly X[]): X => xs[Math.floor(r() * xs.length)]!;
      const t = await inCall();
      t.judge.blockedEitherWay.mockImplementation(async (u: string) => u === "blocked");
      let version = 3;
      const joins: Record<string, number> = { a: 1, c: 3, d: 4, blocked: 5, stranger: 6 };
      for (let step = 0; step < 30 && t.current()?.mesh; step++) {
        const who = pick(PEOPLE);
        const op = Math.floor(r() * 9);
        const label = `seed ${s} step ${step} op ${op} ${who}`;
        if (op <= 2) {
          // The server's state: each person joined, ringing, gone or not there.
          const seats = [seat(seatOfUser("b"), "joined", 2)];
          for (const p of PEOPLE) {
            const x = r();
            if (x < 0.15 && joins[p]! < 40) joins[p] = joins[p]! + 10;
            if (x < 0.45) seats.push(seat(seatOfUser(p[0]!), "joined", joins[p]!));
            else if (x < 0.6) seats.push(seat(seatOfUser(p[0]!), "ringing", 0));
            else if (x < 0.8)
              seats.push(seat(seatOfUser(p[0]!), "gone", joins[p]!, pick(["LEFT", "SILENT"])));
          }
          version += r() < 0.7 ? 1 : 0;
          t.answers.heartbeat = [wire(version, seats)];
          t.ticks[0]!.onTick();
        } else if (op === 3) {
          // A roster, true or forged, from a party held or not.
          await t.calls.onGroupEvent(
            rosterFrom(pick(["a", "c", "d"]), [[seatOfUser(who[0]!), who]]),
          );
        } else if (op === 4) {
          t.calls.onPartyLeaving(CALL, who, pick([joins[who]!, 1, 99]));
        } else if (op === 5) {
          await t.calls.handler.onFrame(offer(who, pick([joins[who]!, 1, 50]), pick([1, 2, 3])));
        } else if (op === 6) {
          (t.calls.handler as unknown as { onPairLost(u: string, w: string): void }).onPairLost(
            who,
            "connect_timeout",
          );
        } else if (op === 7) {
          t.mesh()?.deviceRemoved(who, `${who}-dev`);
          await t.calls.partyDeviceRemoved(CALL, who);
        } else {
          if (r() < 0.5) t.calls.onCallChanged(CALL);
          else {
            t.judge.blockedEitherWay.mockImplementation(
              async (u: string) => u === "blocked" || u === who,
            );
            await t.calls.partyBlocked(CALL, who);
          }
        }
        await flush();
        expect([label, audience(t)]).toEqual([label, []]);
      }
    }
  });
});

describe("the intruder", () => {
  const stays = (extra: unknown[] = []) =>
    wire(3, [
      seat(seatOfUser("a"), "joined", 1),
      seat(seatOfUser("b"), "joined", 2),
      seat(seatOfUser("c"), "joined", 3),
      ...extra,
    ]);

  it("a party says I left to this phone alone and keeps beating: drawn with no name, sent nothing", async () => {
    const t = await inCall();
    t.answers.heartbeat = [stays(), stays(), stays()];
    t.calls.onPartyLeaving(CALL, "a", 1);
    for (let i = 0; i < 3; i++) {
      t.ticks[0]!.onTick();
      await flush();
    }
    // It offers again under the same join: nothing opens.
    await t.calls.handler.onFrame(offer("a", 1, 1));
    await flush();
    expect(t.current()?.participants.get(`unnamed:${seatOfUser("a")}`)?.meshStatus).toBe("unnamed");
    expect(t.webrtc.pcs.has("a")).toBe(false);
    expect(audience(t)).toEqual([]);
  });

  it("a device removed from its roster beats on: drawn with no name, sent nothing", async () => {
    const t = await inCall();
    t.mesh()!.deviceRemoved("a", "a-dev");
    await t.calls.partyDeviceRemoved(CALL, "a");
    t.answers.heartbeat = [stays()];
    t.ticks[0]!.onTick();
    await flush();
    await t.calls.handler.onFrame(offer("a", 1, 1));
    await flush();
    expect(t.current()?.participants.get(`unnamed:${seatOfUser("a")}`)?.meshStatus).toBe("unnamed");
    expect(t.webrtc.pcs.has("a")).toBe(false);
    expect(audience(t)).toEqual([]);
  });

  it("a forged roster names someone blocked: drawn with no name, its offers open nothing", async () => {
    const t = await inCall();
    const X = seatOfUser("e");
    // Ringing: no join of its own judges it again, the roster's admission alone does.
    t.answers.heartbeat = [stays([seat(X, "ringing", 0)])];
    await t.calls.onGroupEvent(rosterFrom("a", [[X, "blocked"]]));
    t.ticks[0]!.onTick();
    await flush();
    await t.calls.handler.onFrame(offer("blocked", 7, 1));
    await flush();
    expect(t.current()?.participants.get(`unnamed:${X}`)?.meshStatus).toBe("unnamed");
    expect(t.webrtc.pcs.has("blocked")).toBe(false);
    expect(audience(t)).toEqual([]);
  });

  it("a removed person added back by a modified party, with no veto, is refused and never hidden", async () => {
    const t = await inCall();
    const D1 = seatOfUser("d");
    const D2 = seatOfUser("e");
    t.answers.heartbeat = [stays([seat(D1, "joined", 4)])];
    await t.calls.onGroupEvent(rosterFrom("a", [[D1, "d"]]));
    t.ticks[0]!.onTick();
    await flush();
    // The host removed d; a modified a adds d again on a new seat and names it, no veto asked.
    t.answers.heartbeat = [
      stays([
        { seat_id: D1, state: "gone", left_reason: "LEFT", join_seq: 4, removed: true },
        seat(D2, "joined", 8),
      ]),
    ];
    await t.calls.onGroupEvent(rosterFrom("a", [[D2, "d"]]));
    t.ticks[0]!.onTick();
    await flush();
    await t.calls.handler.onFrame(offer("d", 8, 1));
    await flush();
    // Only the host brings back a person the host removed: d's new seat is someone in the
    // call this phone will not pair with — drawn with no name, sent nothing.
    // MUTATION: admitted — a modified party brings back the person the host removed.
    const call = t.current()!;
    expect(call.participants.has("d")).toBe(false);
    expect(call.participants.get(`unnamed:${D2}`)?.meshStatus).toBe("unnamed");
    expect(t.webrtc.pcs.has("d")).toBe(false);
    expect(audience(t)).toEqual([]);
  });
});
