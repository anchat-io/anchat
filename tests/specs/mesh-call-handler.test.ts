/**
 * The mesh core: the handover from the 1:1
 * handler, the joiner's offers, a party joining, leaving and dropping, the
 * join epoch of a frame, and the camera's budget at every change of the number
 * of pairs.
 *
 * The REAL MeshCallHandler, MeshPairs and MeshSignaling and the REAL
 * P2PCallHandler's release, over a fake WebRTC manager (one entry per peer
 * connection, events emitted by the test) and a scripted CallCrypto.
 *
 * MUTATIONS (each fails the named case, on a Jest-mapped copy):
 *   - releaseToMesh leaves the WebRTC listeners on                   → "the 1:1 handler lets go of its listeners and timers, closes nothing"
 *   - adoptFromDirect opens a new connection to the other party      → "keeps the 1:1 connection: nothing is closed, opened or offered"
 *   - startAsJoiner skips a party whose device is not named yet      → "the joiner offers to every joined party, its device known or not, and to no one else"
 *   - adoptFromDirect holds the peer under another join than its seat's → "the original pair keeps its roles: the caller offers, the callee answers"
 *   - rejoined keeps the old pairs                                    → "a re-bind makes every pair again, this phone offering under its new join"
 *   - onFrame lets a stale join's frame through                      → "drops a frame of an older join by name"
 *   - MeshPairs "failed" with no restart ends the call               → "a pair that fails drops that pair only"
 *   - the budget not re-applied on a leave                           → "sets every sender's cap again when a party leaves"
 *   - onFrame drops a candidate that comes before any pair           → "keeps a joiner's candidates that come before its offer, for the pair the offer opens"
 *   - a renegotiation request answered with an offer while ours is out → "a request that overtakes the answer to our offer is made after that answer"
 *   - MeshPairs.open closes (forgets) before taking the early ones   → "keeps a joiner's candidates that come before its offer, for the pair the offer opens"
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("@/calling/native/CallKeepService", () => ({
  getCallKeepService: () => ({ updatePipStream: jest.fn() }),
}));
jest.mock("@/calling/managers/WebRTCManager", () => ({
  WebRTCManager: class {},
  ensureMediaPermissions: async () => undefined,
}));
jest.mock("@/calling/managers/CallSignaling", () => ({ sendBestEffort: () => undefined }));
jest.mock("@/calling/services/CallHistoryService", () => ({ deriveStatus: () => "COMPLETED" }));
jest.mock("@/infrastructure/turn", () => ({ TurnUnavailableError: class extends Error {} }));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  MeshCallHandler,
  NO_ANSWER_SHOWN_MS,
  type MeshHost,
} from "@/calling/managers/handlers/MeshCallHandler";
import { P2PCallHandler } from "@/calling/managers/handlers/P2PCallHandler";
import { offerWireSeq } from "@/calling/mesh/offerNumber";
import { MeshSignaling } from "@/calling/mesh/MeshSignaling";
import { CallSessionStore } from "@/core/use-cases/calls/callSessions";
import { meshSendBudget } from "@/calling/media/videoSenderPolicy";
import { logger } from "@/infrastructure/logger";
import { CallDirection, CallState, CallType, type Call } from "@/calling/types/CallTypes";

type Listener = (e: Record<string, unknown>) => void;

function fakeWebRTC() {
  const listeners = new Map<string, Listener[]>();
  const pcs = new Map<
    string,
    { polite: boolean; signalingState: string; remoteDescription: unknown }
  >();
  const w = {
    pcs,
    budgets: [] as number[],
    created: [] as string[],
    closed: [] as string[],
    on(event: string, fn: Listener) {
      listeners.set(event, [...(listeners.get(event) ?? []), fn]);
    },
    emit(event: string, payload: Record<string, unknown>) {
      for (const fn of listeners.get(event) ?? []) fn(payload);
    },
    removeAllListeners: jest.fn(() => listeners.clear()),
    listenerCount: (event: string) => listeners.get(event)?.length ?? 0,
    async createPeerConnection(peerId: string, opts?: { polite?: boolean }) {
      w.created.push(peerId);
      pcs.set(peerId, {
        polite: !!opts?.polite,
        signalingState: "stable",
        remoteDescription: null,
      });
    },
    closePeerConnection(peerId: string) {
      w.closed.push(peerId);
      pcs.delete(peerId);
    },
    getPeerConnection: (peerId: string) => pcs.get(peerId),
    createOffer: jest.fn(async (peerId: string) => {
      pcs.get(peerId)!.signalingState = "have-local-offer";
      return { type: "offer", sdp: `offer-to-${peerId}` };
    }),
    handleRemoteOffer: jest.fn(async (peerId: string) => {
      pcs.get(peerId)!.remoteDescription = {};
      return { type: "answer", sdp: `answer-to-${peerId}` };
    }),
    handleRemoteAnswer: jest.fn(async (_peerId: string) => true),
    addIceCandidate: jest.fn(async () => undefined),
    renegotiate: jest.fn(async (): Promise<{ type: string; sdp: string } | null> => null),
    attemptIceRestart: jest.fn(async () => ({ type: "offer", sdp: "restart" })),
    canAttemptIceRestart: jest.fn(() => true),
    resetIceRestartAttempts: () => undefined,
    applyVideoSenderPolicy: async () => undefined,
    sendingKinds: () => ["audio"],
    ensureReceiving: () => false,
    getConnectionStats: async () => null,
    applySendBudget: jest.fn(async (b: { maxBitrateBps: number }) => {
      w.budgets.push(b.maxBitrateBps);
    }),
  };
  return w;
}

function scriptedCrypto() {
  const crypto = {
    targetsFor: async (userId: string) => [{ userId, deviceId: `${userId}-dev` }],
    seal: async (
      store: CallSessionStore,
      _d: unknown,
      t: Array<{ userId: string; deviceId: string }>,
    ) => {
      for (const x of t)
        if (!store.devicesOf(x.userId).includes(x.deviceId))
          store.save(x.userId, x.deviceId, {} as never);
      return { frame: {}, refused: [] };
    },
    open: async () => ({ ok: false, reason: "not-for-this-device" }),
  };
  return crypto;
}

function call(over: Partial<Call> = {}): Call {
  return {
    callId: "c1",
    conversationId: "dm",
    callType: CallType.VIDEO,
    direction: CallDirection.OUTGOING,
    state: CallState.CONNECTED,
    callerId: "a",
    calleeId: "b",
    isGroupCall: false,
    participants: new Map([
      ["a", { userId: "a" } as never],
      ["b", { userId: "b", displayName: "Bea" } as never],
    ]),
    startedAt: 0,
    connectedAt: 1,
    duration: 0,
    isLocalAudioMuted: false,
    isLocalVideoEnabled: true,
    isSpeakerEnabled: true,
    networkQuality: 5,
    ...over,
  };
}

function setup(self = "a") {
  const webrtc = fakeWebRTC();
  const sent: Array<{ to: string; data: Record<string, unknown> }> = [];
  let mesh: MeshSignaling | null = null;
  const crypto = scriptedCrypto();
  const open = (id: string, store: CallSessionStore) => {
    mesh = new MeshSignaling(
      id,
      store,
      () => crypto as never,
      async (to, _t, data) => {
        sent.push({ to, data });
      },
    );
    return mesh;
  };
  const signaling = {
    handOverToMesh: jest.fn((_origin: string, id: string, _peerJoin: number) => {
      const m = open(id, new CallSessionStore());
      void m.partyJoined({ userId: "b", deviceId: "b-dev", joinSeq: 1 });
      return m;
    }),
    startMesh: (id: string) => open(id, new CallSessionStore()),
    meshOf: (id: string) => (mesh?.callId === id ? mesh : null),
    sendOwnMediaTo: jest.fn(async () => undefined),
  };
  let current: Call | null = null;
  const states: CallState[] = [];
  const emitted: string[] = [];
  const host: MeshHost = {
    getUserId: () => self,
    getCurrentCall: () => current,
    setCurrentCall: c => {
      current = c;
    },
    updateCallState: s => {
      states.push(s);
      if (current) current.state = s;
    },
    emit: (event: string) => {
      emitted.push(event);
      return true;
    },
    getWebRTCManager: () => webrtc as never,
    getSignaling: () => signaling as never,
    resolveUserProfile: async (id: string) => ({ displayName: id.toUpperCase() }),
    clearCallTimers: jest.fn(),
  };
  const handler = new MeshCallHandler(host);
  live.push(handler);
  return {
    webrtc,
    sent,
    signaling,
    host,
    handler,
    states,
    emitted,
    mesh: () => mesh!,
    current: () => current,
    seat: (c: Call) => {
      current = c;
    },
  };
}

const flush = () => new Promise(r => setImmediate(r));

/** Every handler a case made: its pairs and its speaking timer end with the case, failed or not. */
const live: MeshCallHandler[] = [];
beforeEach(() => jest.clearAllMocks());
afterEach(() => {
  for (const h of live.splice(0)) h.end();
});

describe("the handover from the 1:1 handler", () => {
  it("the 1:1 handler lets go of its listeners and timers, closes nothing", () => {
    const t = setup();
    const origin = call();
    t.seat(origin);
    const p2p = new P2PCallHandler({
      getCurrentCall: () => origin,
      getWebRTCManager: () => t.webrtc,
    } as never);
    t.webrtc.on("connection:state_changed", () => undefined);
    p2p.releaseToMesh("c1");
    expect(t.webrtc.removeAllListeners).toHaveBeenCalled();
    expect(t.webrtc.listenerCount("connection:state_changed")).toBe(0);
    // No invite retransmit any more (the ring is a stored deposit); its offer request goes.
    expect((p2p as unknown as { offerRequest: unknown }).offerRequest).toBeNull();
    expect(t.webrtc.closed).toEqual([]);
    expect(() => p2p.releaseToMesh("other")).toThrow(/not the call to release/);
  });

  it("no 1:1 path calls the release, and the 1:1 handler has no mesh branch", () => {
    const src = readFileSync(
      join(__dirname, "..", "..", "src", "calling", "managers", "handlers", "P2PCallHandler.ts"),
      "utf8",
    );
    const start = src.indexOf("  releaseToMesh(callId: string): void {");
    const end = src.indexOf("\n  }\n", start);
    const outside = src.slice(0, src.lastIndexOf("/**", start)) + src.slice(end);
    expect(outside).not.toMatch(/mesh/i);
  });

  it("keeps the 1:1 connection: nothing is closed, opened or offered", async () => {
    const t = setup();
    const origin = call();
    t.seat(origin);
    const direct = { releaseToMesh: jest.fn() };
    const adopted = await t.handler.adoptFromDirect(direct, origin, "g1", ["c"], {
      self: 1,
      peer: 1,
    });
    expect(direct.releaseToMesh).toHaveBeenCalledWith("c1");
    expect(t.host.clearCallTimers).toHaveBeenCalled();
    expect(t.webrtc.created).toEqual([]);
    expect(t.webrtc.closed).toEqual([]);
    expect(t.webrtc.createOffer).not.toHaveBeenCalled();
    expect(t.sent).toEqual([]);
    expect(adopted).not.toBe(origin);
    expect(adopted).toMatchObject({
      callId: "g1",
      mesh: { originCallId: "c1", ringConversationId: null, ringId: null },
      state: CallState.CONNECTED,
    });
    expect(t.current()).toBe(adopted);
    expect(t.handler.pairCount()).toBe(1);
    expect(t.webrtc.budgets).toEqual([meshSendBudget(1).maxBitrateBps]);
    await flush();
    expect(adopted.participants.get("c")?.meshStatus).toBe("ringing");
    expect(adopted.participants.get("b")?.meshStatus).toBe("connected");
    t.handler.end();
  });

  it("the original pair keeps its roles: the caller offers, the callee answers", async () => {
    const t = setup("b");
    const origin = call({ direction: CallDirection.INCOMING, calleeId: "b", callerId: "a" });
    t.seat(origin);
    t.signaling.handOverToMesh.mockImplementationOnce(
      (_o: string, id: string, peerJoin: number) => {
        const m = t.signaling.startMesh(id);
        void m.partyJoined({ userId: "a", deviceId: "a-dev", joinSeq: peerJoin });
        return m;
      },
    );
    await t.handler.adoptFromDirect({ releaseToMesh: () => undefined }, origin, "g1", [], {
      self: 2,
      peer: 1,
    });
    expect(t.signaling.handOverToMesh).toHaveBeenCalledWith("c1", "g1", 1);
    expect(t.handler.heldParties().get("a")).toEqual({
      userId: "a",
      deviceId: "a-dev",
      joinSeq: 1,
    });
    t.handler.end();
  });
});

describe("nothing of a party that is not held", () => {
  it("a party that left while its offer waited on its lane gets no pair and no tile", async () => {
    const t = setup("c");
    const ring = call({
      callId: "g1",
      direction: CallDirection.INCOMING,
      participants: new Map(),
      mesh: { originCallId: null, ringConversationId: "dm", ringId: "f".repeat(32) },
    });
    t.seat(ring);
    // The offer's ICE gathering holds b's lane while a's leave comes.
    let gathered!: () => void;
    t.webrtc.createOffer.mockImplementationOnce(async (peerId: string) => {
      await new Promise<void>(r => (gathered = r));
      t.webrtc.pcs.get(peerId)!.signalingState = "have-local-offer";
      return { type: "offer", sdp: `offer-to-${peerId}` };
    });
    const mesh = t.signaling.startMesh("g1");
    const starting = t.handler.startAsJoiner(ring, mesh, 3, [
      { userId: "b", deviceId: "b-dev", joinSeq: 2 },
      { userId: "a", deviceId: "a-dev", joinSeq: 1 },
    ]);
    await flush();
    await t.handler.partyLeft("a", true, "LEFT");
    gathered();
    await starting;
    await flush();
    // MUTATION: no guard in `offerTo` — a's queued offer opens a pair and a tile for good.
    expect(t.webrtc.created).toEqual(["b"]);
    expect(t.sent.filter(x => x.to === "a")).toEqual([]);
    expect(ring.participants.has("a")).toBe(false);
  });

  it("a tile whose name is read after the party left is not born", async () => {
    const t = setup("c");
    const ring = call({
      callId: "g1",
      direction: CallDirection.INCOMING,
      participants: new Map(),
      mesh: { originCallId: null, ringConversationId: "dm", ringId: "f".repeat(32) },
    });
    t.seat(ring);
    let named!: () => void;
    t.host.resolveUserProfile = async (id: string) => {
      await new Promise<void>(r => (named = r));
      return { displayName: id };
    };
    const mesh = t.signaling.startMesh("g1");
    await t.handler.startAsJoiner(ring, mesh, 3, []);
    await t.handler.partyRung(mesh, "d");
    await t.handler.partyLeft("d", true, "LEFT");
    named();
    await flush();
    // MUTATION: not checked again after the read — d's tile is born and nothing removes it.
    expect(ring.participants.has("d")).toBe(false);
  });
});

describe("the joiner", () => {
  it("the joiner offers to every joined party, its device known or not, and to no one else", async () => {
    const t = setup("c");
    const ring = call({
      callId: "g1",
      direction: CallDirection.INCOMING,
      mesh: { originCallId: null, ringConversationId: "dm", ringId: "f".repeat(32) },
    });
    t.seat(ring);
    const mesh = t.signaling.startMesh("g1");
    await t.handler.startAsJoiner(ring, mesh, 3, [
      { userId: "a", deviceId: "a-dev", joinSeq: 1 },
      { userId: "b", deviceId: null, joinSeq: 2 },
    ]);
    expect(t.webrtc.created).toEqual(["a", "b"]);
    expect(t.webrtc.pcs.get("a")?.polite).toBe(false);
    expect(t.sent.map(s => [s.to, s.data.type, s.data.joinSeq])).toEqual([
      ["a", "call.mesh.offer", 3],
      ["b", "call.mesh.offer", 3],
    ]);
    expect(t.webrtc.budgets[0]).toBe(meshSendBudget(2).maxBitrateBps);
    t.handler.end();
  });

  it("a re-bind makes every pair again, this phone offering under its new join", async () => {
    const t = setup("c");
    const ring = call({
      callId: "g1",
      direction: CallDirection.INCOMING,
      mesh: { originCallId: null, ringConversationId: "dm", ringId: "f".repeat(32) },
    });
    t.seat(ring);
    const mesh = t.signaling.startMesh("g1");
    await t.handler.startAsJoiner(ring, mesh, 3, [{ userId: "a", deviceId: "a-dev", joinSeq: 1 }]);
    await t.handler.rejoined(mesh, 5, [{ userId: "a", deviceId: "a-dev", joinSeq: 1 }]);
    expect(t.webrtc.closed).toEqual(["a"]);
    expect(t.webrtc.created).toEqual(["a", "a"]);
    expect(t.sent.map(s => [s.to, s.data.type, s.data.joinSeq])).toEqual([
      ["a", "call.mesh.offer", 3],
      ["a", "call.mesh.offer", 5],
    ]);
    t.handler.end();
  });

  it("a new join of a party is theirs to offer: this phone waits for it", async () => {
    const t = setup();
    const origin = call();
    t.seat(origin);
    await t.handler.adoptFromDirect({ releaseToMesh: () => undefined }, origin, "g1", ["c"], {
      self: 1,
      peer: 1,
    });
    await t.handler.partyJoined({ userId: "c", deviceId: "c-dev", joinSeq: 1 });
    expect(t.webrtc.created).toEqual([]);
    t.handler.end();
  });
});

describe("frames and pairs", () => {
  async function adopted() {
    const t = setup();
    const origin = call();
    t.seat(origin);
    await t.handler.adoptFromDirect({ releaseToMesh: () => undefined }, origin, "g1", [], {
      self: 1,
      peer: 1,
    });
    await t.handler.partyJoined({ userId: "c", deviceId: "c-dev", joinSeq: 2 });
    return t;
  }
  const frame = (
    from: string,
    type: string,
    joinSeq: number,
    extra: Record<string, unknown> = {},
  ) => ({
    from,
    data: {
      type,
      callId: "g1",
      senderId: from,
      joinSeq,
      offerSeq: 1,
      sdp: JSON.stringify({ type: "offer", sdp: "x" }),
      ...extra,
    },
  });

  it("a joiner's offer opens a polite pair, answered to that party alone", async () => {
    const t = await adopted();
    await t.handler.onFrame(frame("c", "call.mesh.offer", 2));
    expect(t.webrtc.pcs.get("c")?.polite).toBe(true);
    expect(t.sent.map(s => [s.to, s.data.type])).toEqual([["c", "call.mesh.answer"]]);
    expect(t.webrtc.budgets.at(-1)).toBe(meshSendBudget(2).maxBitrateBps);
    t.handler.end();
  });

  it("drops a frame of an older join by name", async () => {
    const t = await adopted();
    await t.handler.onFrame(frame("c", "call.mesh.offer", 2));
    t.webrtc.handleRemoteOffer.mockClear();
    await t.handler.onFrame(frame("c", "call.mesh.offer", 1));
    expect(t.webrtc.handleRemoteOffer).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith("call.mesh.stale_join_frame", expect.anything());
    t.handler.end();
  });

  it("an offer under a newer join replaces the pair's connection", async () => {
    const t = await adopted();
    await t.handler.onFrame(frame("c", "call.mesh.offer", 2));
    await t.handler.partyJoined({ userId: "c", deviceId: "c-dev", joinSeq: 3 });
    await t.handler.onFrame(frame("c", "call.mesh.offer", 3));
    expect(t.webrtc.closed).toEqual(["c"]);
    expect(t.webrtc.created).toEqual(["c", "c"]);
    t.handler.end();
  });

  it("an answer or a candidate never opens a newer join", async () => {
    const t = await adopted();
    await t.handler.onFrame(frame("c", "call.mesh.answer", 2));
    expect(t.webrtc.handleRemoteAnswer).not.toHaveBeenCalled();
    t.handler.end();
  });

  it("keeps a joiner's candidates that come before its offer, for the pair the offer opens", async () => {
    // The joiner's candidates leave while its offer is still
    // gathering; they came first and were dropped as "stale".
    const t = await adopted();
    const candidate = { candidate: "candidate:1 1 udp 1 10.0.0.1 9 typ relay", sdpMid: "0" };
    await t.handler.onFrame(
      frame("c", "call.mesh.ice", 2, { candidate: JSON.stringify(candidate) }),
    );
    expect(logger.info).not.toHaveBeenCalledWith("call.mesh.stale_join_frame", expect.anything());
    expect(t.webrtc.created).toEqual([]);
    await t.handler.onFrame(frame("c", "call.mesh.offer", 2));
    expect(t.webrtc.addIceCandidate).toHaveBeenCalledWith("c", candidate);
    t.handler.end();
  });

  it("a pair that fails drops that pair only", async () => {
    const t = await adopted();
    await t.handler.onFrame(frame("c", "call.mesh.offer", 2));
    t.webrtc.emit("connection:state_changed", { peerId: "c", state: "connected" });
    t.webrtc.canAttemptIceRestart.mockReturnValue(false);
    t.webrtc.emit("connection:state_changed", { peerId: "c", state: "failed" });
    await flush();
    expect(t.webrtc.closed).toEqual(["c"]);
    expect(t.handler.pairCount()).toBe(1);
    expect(t.current()?.state).toBe(CallState.CONNECTED);
    expect(t.current()?.participants.get("c")?.meshStatus).toBe("reconnecting");
    t.handler.end();
  });

  it("reconnects the call only while every pair is down", async () => {
    const t = await adopted();
    await t.handler.onFrame(frame("c", "call.mesh.offer", 2));
    t.webrtc.emit("connection:state_changed", { peerId: "c", state: "connected" });
    t.webrtc.emit("connection:state_changed", { peerId: "b", state: "disconnected" });
    expect(t.current()?.state).toBe(CallState.CONNECTED);
    t.webrtc.emit("connection:state_changed", { peerId: "c", state: "disconnected" });
    expect(t.current()?.state).toBe(CallState.RECONNECTING);
    t.handler.end();
  });

  // Seen on phones, three parties: one said it left (its pair closed, the call stayed
  // CONNECTED on another's), then that other said it left — the last pair closed, and the call went
  // CONNECTED -> CONNECTING until the server's end rule ended it.
  it("a party's leave keeps the call CONNECTED, the last one's too", async () => {
    const t = await adopted();
    await t.handler.onFrame(frame("c", "call.mesh.offer", 2));
    t.webrtc.emit("connection:state_changed", { peerId: "c", state: "connected" });
    expect(t.handler.partyLeaving("c", 2)).toBe(true);
    expect(t.current()?.state).toBe(CallState.CONNECTED);
    expect(t.handler.partyLeaving("b", 1)).toBe(true);
    expect(t.handler.pairCount()).toBe(0);
    // MUTATION: no pair read as "connecting" (aggregateState) — CONNECTED -> CONNECTING.
    expect(t.current()?.state).toBe(CallState.CONNECTED);
    expect(t.states).not.toContain(CallState.CONNECTING);
    t.handler.end();
  });

  it("sets every sender's cap again when a party leaves", async () => {
    const t = await adopted();
    await t.handler.onFrame(frame("c", "call.mesh.offer", 2));
    await t.handler.partyLeft("c", true, "LEFT");
    expect(t.webrtc.closed).toEqual(["c"]);
    expect(t.webrtc.budgets.at(-1)).toBe(meshSendBudget(1).maxBitrateBps);
    expect(t.current()?.participants.has("c")).toBe(false);
    t.handler.end();
  });

  it("a party rung who never answered shows as not answered, then leaves the screen", async () => {
    const t = await adopted();
    await t.handler.partyRung(t.mesh(), "d");
    await flush();
    jest.useFakeTimers();
    try {
      await t.handler.partyLeft("d", false, "MISSED");
      expect(t.current()?.participants.get("d")?.meshStatus).toBe("no_answer");
      jest.advanceTimersByTime(NO_ANSWER_SHOWN_MS - 1);
      expect(t.current()?.participants.has("d")).toBe(true);
      // MUTATION: no removal — the tile stays in the grid for good.
      jest.advanceTimersByTime(1);
      expect(t.current()?.participants.has("d")).toBe(false);
    } finally {
      jest.useRealTimers();
    }
    t.handler.end();
  });

  it("a party rung again before the moment is over keeps its new tile", async () => {
    const t = await adopted();
    await t.handler.partyRung(t.mesh(), "d");
    await flush();
    jest.useFakeTimers();
    try {
      await t.handler.partyLeft("d", false, "MISSED");
      await t.handler.partyRung(t.mesh(), "d");
      jest.advanceTimersByTime(NO_ANSWER_SHOWN_MS);
      // MUTATION: the removal ignores the status — a re-added friend vanishes while ringing.
      expect(t.current()?.participants.get("d")?.meshStatus).toBe("ringing");
    } finally {
      jest.useRealTimers();
    }
    t.handler.end();
  });
});

describe("a pair repaired, and the offers that open a fresh connection", () => {
  const offerOf = (from: string, joinSeq: number, offerSeq: number) => ({
    from,
    data: {
      type: "call.mesh.offer",
      callId: "g1",
      senderId: from,
      joinSeq,
      offerSeq,
      sdp: JSON.stringify({ type: "offer", sdp: "x" }),
    },
  });
  const recoverAsk = (from: string, joinSeq: number) => ({
    from,
    data: {
      type: "call.mesh.renegotiate",
      callId: "g1",
      senderId: from,
      joinSeq,
      kinds: [],
      recover: true,
    },
  });
  /** This phone (c) joined under 3; a joined under 1, d under 5. No pair yet with either. */
  async function joinedAt3() {
    const t = setup("c");
    const ring = call({
      callId: "g1",
      direction: CallDirection.INCOMING,
      participants: new Map(),
      mesh: { originCallId: null, ringConversationId: "dm", ringId: "f".repeat(32) },
    });
    t.seat(ring);
    const mesh = t.signaling.startMesh("g1");
    await t.handler.startAsJoiner(ring, mesh, 3, []);
    await t.handler.partyJoined({ userId: "a", deviceId: "a-dev", joinSeq: 1 });
    await t.handler.partyJoined({ userId: "d", deviceId: "d-dev", joinSeq: 5 });
    return t;
  }

  it("the later joiner repairs by offering; the earlier one asks", async () => {
    const t = await joinedAt3();
    expect(
      t.handler
        .unpaired()
        .map(u => u.userId)
        .sort(),
    ).toEqual(["a", "d"]);
    await t.handler.repair("a", "offer");
    await t.handler.repair("d", "ask");
    expect(t.sent.map(x => [x.to, x.data.type, x.data.recover ?? null])).toEqual([
      ["a", "call.mesh.offer", null],
      ["d", "call.mesh.renegotiate", true],
    ]);
    expect(t.handler.unpaired().map(u => u.userId)).toEqual(["d"]);
    t.handler.end();
  });

  it("a recover ask reaching the later joiner with no pair makes it offer; the earlier, nothing", async () => {
    const t = await joinedAt3();
    // a joined earlier and asks: this phone (later) offers.
    await t.handler.onFrame(recoverAsk("a", 1));
    // MUTATION: returned as before — nothing is offered, the pair is never made again.
    expect(t.sent.map(x => [x.to, x.data.type])).toEqual([["a", "call.mesh.offer"]]);
    // d joined later and asks: it is d's turn to offer, not this phone's.
    await t.handler.onFrame(recoverAsk("d", 5));
    expect(t.sent).toHaveLength(1);
    t.handler.end();
  });

  it("with no pair, a first offer from an earlier joiner opens nothing; from a later one it does", async () => {
    const t = await joinedAt3();
    // MUTATION: accepted — a replayed first-stay offer opens a pair that never connects.
    await t.handler.onFrame(offerOf("a", 1, 1));
    expect(t.webrtc.created).toEqual([]);
    await t.handler.onFrame(offerOf("d", 5, 1));
    expect(t.webrtc.created).toEqual(["d"]);
    t.handler.end();
  });

  it("an offer of a newer connection opens a fresh one; a late offer of the older is dropped", async () => {
    const t = await joinedAt3();
    await t.handler.onFrame(offerOf("d", 5, 1));
    await t.handler.onFrame(offerOf("d", 5, 2));
    expect(t.webrtc.created).toEqual(["d"]);
    // d repaired: its new connection (1) numbers its first offer 1 within it.
    await t.handler.onFrame(offerOf("d", 5, offerWireSeq(1, 1)));
    // MUTATION: applied to the old connection — the repair never sets up.
    expect(t.webrtc.closed).toEqual(["d"]);
    expect(t.webrtc.created).toEqual(["d", "d"]);
    const applied = t.webrtc.handleRemoteOffer.mock.calls.length;
    // The old connection's third offer, numbered above the new one's within its own
    // connection, arrives late. It is dropped: the pair survives, nothing applied to it.
    // MUTATION: judged by number alone — applied to the new connection, which refuses it.
    await t.handler.onFrame(offerOf("d", 5, 3));
    expect(t.webrtc.handleRemoteOffer.mock.calls.length).toBe(applied);
    expect(t.webrtc.created).toEqual(["d", "d"]);
    expect(t.webrtc.closed).toEqual(["d"]);
    // The new connection's next offer is a renegotiation of it, applied.
    await t.handler.onFrame(offerOf("d", 5, offerWireSeq(1, 2)));
    expect(t.webrtc.handleRemoteOffer.mock.calls.length).toBe(applied + 1);
    expect(t.webrtc.created).toEqual(["d", "d"]);
    t.handler.end();
  });

  it("an offer already passed in this connection is dropped", async () => {
    const t = await joinedAt3();
    await t.handler.onFrame(offerOf("d", 5, 1));
    await t.handler.onFrame(offerOf("d", 5, 2));
    await t.handler.onFrame(offerOf("d", 5, 1));
    expect(t.webrtc.handleRemoteOffer).toHaveBeenCalledTimes(2);
    expect(t.webrtc.created).toEqual(["d"]);
    t.handler.end();
  });

  it("an offer whose m-lines do not follow the connection's opens a fresh connection", async () => {
    const t = await joinedAt3();
    const sdpOf = (...lines: string[]) =>
      [
        "v=0",
        ...lines.flatMap(l => {
          const [kind, mid] = l.split(":");
          return [`m=${kind} 9 UDP/TLS/RTP/SAVPF 0`, `a=mid:${mid}`];
        }),
      ].join("\r\n");
    await t.handler.onFrame(offerOf("d", 5, 1));
    t.webrtc.pcs.get("d")!.remoteDescription = { sdp: sdpOf("audio:0", "video:1") };
    const reordered = offerOf("d", 5, 2);
    reordered.data.sdp = JSON.stringify({ type: "offer", sdp: sdpOf("video:0", "audio:1") });
    // MUTATION: no m-line check — the platform refuses it and the pair breaks.
    await t.handler.onFrame(reordered);
    expect(t.webrtc.created).toEqual(["d", "d"]);
    // One that keeps the order and adds at the end is the same connection's.
    t.webrtc.pcs.get("d")!.remoteDescription = { sdp: sdpOf("audio:0", "video:1") };
    const grown = offerOf("d", 5, 3);
    grown.data.sdp = JSON.stringify({
      type: "offer",
      sdp: sdpOf("audio:0", "video:1", "video:2"),
    });
    await t.handler.onFrame(grown);
    expect(t.webrtc.created).toEqual(["d", "d"]);
    t.handler.end();
  });

  it("this side numbers a new connection's offers in their own connection", async () => {
    const t = await joinedAt3();
    await t.handler.repair("a", "offer");
    expect(t.sent.at(-1)!.data.offerSeq).toBe(1);
    t.webrtc.emit("connection:state_changed", { peerId: "a", state: "failed" });
    // The pair lost and set up again: a new connection, numbered above the first.
    (t.handler as unknown as { pairs: { close(u: string): void } }).pairs.close("a");
    await t.handler.repair("a", "offer");
    // MUTATION: the connection left out — the new offer is 1 again, read as the old one's.
    expect(t.sent.at(-1)!.data.offerSeq).toBe(offerWireSeq(1, 1));
    t.handler.end();
  });

  it("an offerer gets an offer: a fresh connection once the pair connected, applied before", async () => {
    const t = await joinedAt3();
    await t.handler.repair("a", "offer");
    // Not connected yet: the offer is a collision on this pair, applied as today.
    await t.handler.onFrame(offerOf("a", 1, 1));
    expect(t.webrtc.created).toEqual(["a"]);
    t.webrtc.emit("connection:state_changed", { peerId: "a", state: "connected" });
    // A newer connection of a's: fresh.
    await t.handler.onFrame(offerOf("a", 1, offerWireSeq(1, 1)));
    expect(t.webrtc.created).toEqual(["a", "a"]);
    t.handler.end();
  });

  it("an offerer's first offer from the party after the pair connected opens a fresh one", async () => {
    const t = await joinedAt3();
    await t.handler.repair("a", "offer");
    t.webrtc.emit("connection:state_changed", { peerId: "a", state: "connected" });
    // Connected once: an answerer never offers on it, so this is a new connection of a's.
    // MUTATION: `connectedOnce` dropped — applied to the old connection.
    await t.handler.onFrame(offerOf("a", 1, 1));
    expect(t.webrtc.created).toEqual(["a", "a"]);
    t.handler.end();
  });

  it("the first renegotiation offer on an adopted 1:1 pair is applied to the same connection", async () => {
    const t = setup("b");
    const origin = call({ direction: CallDirection.INCOMING, calleeId: "b", callerId: "a" });
    t.seat(origin);
    t.signaling.handOverToMesh.mockImplementationOnce(
      (_o: string, id: string, peerJoin: number) => {
        const m = t.signaling.startMesh(id);
        void m.partyJoined({ userId: "a", deviceId: "a-dev", joinSeq: peerJoin });
        return m;
      },
    );
    await t.handler.adoptFromDirect({ releaseToMesh: () => undefined }, origin, "g1", [], {
      self: 2,
      peer: 1,
    });
    t.webrtc.pcs.set("a", { polite: true, signalingState: "stable", remoteDescription: {} });
    // MUTATION: `offer_seq === 1` read as fresh — the live 1:1 connection is replaced.
    await t.handler.onFrame(offerOf("a", 1, 1));
    expect(t.webrtc.created).toEqual([]);
    expect(t.webrtc.handleRemoteOffer).toHaveBeenCalledWith("a", expect.anything());
    t.handler.end();
  });

  async function adoptedAs(self: string, peer: string, direction: CallDirection) {
    const t = setup(self);
    const origin = call({
      direction,
      callerId: direction === CallDirection.OUTGOING ? self : peer,
      calleeId: direction === CallDirection.OUTGOING ? peer : self,
    });
    t.seat(origin);
    t.signaling.handOverToMesh.mockImplementationOnce(
      (_o: string, id: string, peerJoin: number) => {
        const m = t.signaling.startMesh(id);
        void m.partyJoined({ userId: peer, deviceId: `${peer}-dev`, joinSeq: peerJoin });
        return m;
      },
    );
    return { t, origin };
  }

  it("a repair of the adopted 1:1 pair is numbered above it", async () => {
    const { t, origin } = await adoptedAs("b", "a", CallDirection.OUTGOING);
    await t.handler.adoptFromDirect({ releaseToMesh: () => undefined }, origin, "g1", [], {
      self: 2,
      peer: 1,
    });
    (t.handler as unknown as { pairs: { close(u: string): void } }).pairs.close("a");
    await t.handler.repair("a", "offer");
    // MUTATION: the adopted connection's number not recorded — the repair is offer 1 of
    // connection 0 again, which the other phone drops as stale.
    expect(t.sent.at(-1)!.data.offerSeq).toBe(offerWireSeq(1, 1));
    t.handler.end();
  });

  it("an offer of a later connection opens a fresh one on the adopted pair, and its first renegotiation does not", async () => {
    const first = await adoptedAs("a", "b", CallDirection.INCOMING);
    await first.t.handler.adoptFromDirect(
      { releaseToMesh: () => undefined },
      first.origin,
      "g1",
      [],
      { self: 1, peer: 2 },
    );
    first.t.webrtc.pcs.set("b", { polite: true, signalingState: "stable", remoteDescription: {} });
    await first.t.handler.onFrame(offerOf("b", 2, 1));
    expect(first.t.webrtc.created).toEqual([]);
    await first.t.handler.onFrame(offerOf("b", 2, offerWireSeq(1, 1)));
    expect(first.t.webrtc.created).toEqual(["b"]);
    first.t.handler.end();

    const alone = await adoptedAs("a", "b", CallDirection.INCOMING);
    await alone.t.handler.adoptFromDirect(
      { releaseToMesh: () => undefined },
      alone.origin,
      "g1",
      [],
      { self: 1, peer: 2 },
    );
    alone.t.webrtc.pcs.set("b", { polite: true, signalingState: "stable", remoteDescription: {} });
    // MUTATION: their connection 0 not recorded at adoption — the connection-1 offer is read
    // as their first and applied to the held 1:1 connection.
    await alone.t.handler.onFrame(offerOf("b", 2, offerWireSeq(1, 1)));
    expect(alone.t.webrtc.created).toEqual(["b"]);
    alone.t.handler.end();
  });
});

describe("a joiner whose first offer is still out", () => {
  it("a request that overtakes the answer to our offer is made after that answer", async () => {
    // The re-joined party offered; the answerer answered and at once asked for
    // an offer its camera could ride. The request came first: an offer made
    // then replaced the one the answer was for ("the order of m-lines in answer
    // doesn't match order in offer"), and the pair never set up.
    const t = setup("d");
    const ring = call({
      callId: "g1",
      direction: CallDirection.INCOMING,
      mesh: { originCallId: null, ringConversationId: "dm", ringId: "2026-11-08T14:03:21.517Z" },
    });
    t.seat(ring);
    const mesh = t.signaling.startMesh("g1");
    await t.handler.startAsJoiner(ring, mesh, 2, [{ userId: "c", deviceId: "c-dev", joinSeq: 1 }]);
    expect(t.webrtc.pcs.get("c")?.signalingState).toBe("have-local-offer");
    t.webrtc.renegotiate.mockImplementation(async () => ({ type: "offer", sdp: "second" }));
    t.webrtc.handleRemoteAnswer.mockImplementation(async (peerId: string) => {
      t.webrtc.pcs.get(peerId)!.signalingState = "stable";
      return true;
    });
    const frame = (type: string, extra: Record<string, unknown> = {}) => ({
      from: "c",
      data: { type, callId: "g1", senderId: "c", joinSeq: 1, ...extra },
    });

    await t.handler.onFrame(frame("call.mesh.renegotiate", { kinds: ["audio", "video"] }));
    expect(t.webrtc.renegotiate).not.toHaveBeenCalled();

    await t.handler.onFrame(
      frame("call.mesh.answer", { sdp: JSON.stringify({ type: "answer", sdp: "a" }) }),
    );
    expect(t.webrtc.renegotiate).toHaveBeenCalledTimes(1);
    expect(t.sent.map(x => [x.to, x.data.type])).toEqual([
      ["c", "call.mesh.offer"],
      ["c", "call.mesh.offer"],
    ]);
    // Owed once: a later answer makes no third offer.
    await t.handler.onFrame(
      frame("call.mesh.answer", { sdp: JSON.stringify({ type: "answer", sdp: "b" }) }),
    );
    expect(t.webrtc.renegotiate).toHaveBeenCalledTimes(1);
    t.handler.end();
  });

  it("a request on a pair at rest is offered at once, as before", async () => {
    const t = setup("d");
    const ring = call({
      callId: "g1",
      direction: CallDirection.INCOMING,
      mesh: { originCallId: null, ringConversationId: "dm", ringId: "2026-11-08T14:03:21.517Z" },
    });
    t.seat(ring);
    const mesh = t.signaling.startMesh("g1");
    await t.handler.startAsJoiner(ring, mesh, 2, [{ userId: "c", deviceId: "c-dev", joinSeq: 1 }]);
    t.webrtc.pcs.get("c")!.signalingState = "stable";
    t.webrtc.renegotiate.mockImplementation(async () => ({ type: "offer", sdp: "second" }));
    await t.handler.onFrame({
      from: "c",
      data: {
        type: "call.mesh.renegotiate",
        callId: "g1",
        senderId: "c",
        joinSeq: 1,
        kinds: ["audio"],
      },
    });
    expect(t.webrtc.renegotiate).toHaveBeenCalledTimes(1);
    t.handler.end();
  });
});
