/**
 * A mesh pair's negotiation runs one step at a time.
 *
 * The Pixel answered the joining XR's first offer, then its second offer (the
 * camera) was handled beside a third: both set their remote description, the
 * first answer was made against the later offer, and the second `createAnswer`
 * ran in "stable" — "Called in wrong signalingState: stable", and the XR never
 * saw the Pixel. An iPhone made several offers side by side and an answer was
 * applied to an offer it was not made for ("the order of m-lines in answer
 * doesn't match order in offer").
 *
 * The REAL MeshCallHandler, MeshPairs, MeshSignaling and MeshNegotiation over a
 * fake WebRTC manager that keeps a signaling state the way a peer connection
 * does, with an await between each native step (so two unserialised steps
 * interleave exactly as on the device), and refuses what a peer connection
 * refuses.
 *
 * MUTATIONS (each fails the named case, on a Jest-mapped copy):
 *   - onFrame calls applyFrame directly, no lane                     → "two offers back to back from one party get one answer each, in order"
 *   - onNegotiationNeeded queued beside the lane, not on it          → "two wishes to renegotiate at once make one offer, not two"
 *   - onAnswer applies an answer whatever offer it names             → "an answer to an older offer is never applied to the newer one"
 *   - onOffer keeps the rolled-back offer as the one out             → "glare: the polite side rolls its offer back and answers theirs"
 *   - onOffer answers without `answersOffer`                         → "two offers back to back from one party get one answer each, in order"
 *   - onStepFailed logs and queues no recovery                       → "a step that fails is said by name and the offerer offers afresh"
 *   - onStepFailed recovers for ever (no bound)                      → "an answerer that keeps failing asks again, then gives the pair up"
 *   - MeshNegotiation.bounded without the stall timer                → "a step that never settles is failed past the bound, and the lane goes on"
 *   - MeshNegotiation.run lets a failure break the chain             → "steps run one at a time, in order, and a failure does not stop the lane"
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

import { MeshCallHandler, type MeshHost } from "@/calling/managers/handlers/MeshCallHandler";
import { MeshSignaling } from "@/calling/mesh/MeshSignaling";
import {
  MESH_NEGOTIATION_MAX_RECOVERIES,
  MeshNegotiation,
  MeshNegotiationStalledError,
} from "@/calling/mesh/meshNegotiation";
import { CallSessionStore } from "@/core/use-cases/calls/callSessions";
import { ICE_RESTART_DELAY_MS } from "@/calling/managers/constants";
import { logger } from "@/infrastructure/logger";
import { CallDirection, CallState, CallType, type Call } from "@/calling/types/CallTypes";

type Listener = (e: Record<string, unknown>) => void;

interface FakePc {
  polite: boolean;
  signalingState: string;
  remoteDescription: unknown;
  connectionState: string;
  localOffer: string | null;
  remoteOffer: string | null;
}

/** A few turns of the microtask queue: where a native call yields. */
async function tick(): Promise<void> {
  for (let i = 0; i < 3; i++) await Promise.resolve();
}

/** Lets every queued step run to its end. */
async function settle(): Promise<void> {
  for (let i = 0; i < 40; i++) await tick();
}

const M_LINES =
  "Failed to set remote answer sdp: The order of m-lines in answer doesn't match order in offer. Rejecting answer.";

function stateful() {
  const listeners = new Map<string, Listener[]>();
  const pcs = new Map<string, FakePc>();
  let made = 0;
  const pc = (peerId: string) => {
    const p = pcs.get(peerId);
    if (!p) throw new Error(`No peer connection found for ${peerId}`);
    return p;
  };
  const offer = async (peerId: string) => {
    const p = pc(peerId);
    await tick(); // createOffer
    if (p.signalingState === "have-remote-offer") {
      throw new Error("Called in wrong signalingState: have-remote-offer");
    }
    p.localOffer = `offer#${++made}`;
    p.signalingState = "have-local-offer";
    return { type: "offer", sdp: p.localOffer };
  };
  const w = {
    pcs,
    closed: [] as string[],
    on(event: string, fn: Listener) {
      listeners.set(event, [...(listeners.get(event) ?? []), fn]);
    },
    emit(event: string, payload: Record<string, unknown>) {
      for (const fn of listeners.get(event) ?? []) fn(payload);
    },
    removeAllListeners: () => listeners.clear(),
    async createPeerConnection(peerId: string, opts?: { polite?: boolean }) {
      pcs.set(peerId, {
        polite: !!opts?.polite,
        signalingState: "stable",
        remoteDescription: null,
        connectionState: "new",
        localOffer: null,
        remoteOffer: null,
      });
    },
    closePeerConnection(peerId: string) {
      w.closed.push(peerId);
      pcs.delete(peerId);
    },
    getPeerConnection: (peerId: string) => pcs.get(peerId),
    createOffer: jest.fn(offer),
    renegotiate: jest.fn(async (peerId: string, _opts?: { iceRestart?: boolean }) => offer(peerId)),
    attemptIceRestart: jest.fn(async (peerId: string) => offer(peerId)),
    // WebRTCManager.handleRemoteOffer's perfect negotiation, step by step.
    handleRemoteOffer: jest.fn(async (peerId: string, desc: { sdp: string }) => {
      const p = pc(peerId);
      const collision = p.signalingState !== "stable";
      if (collision && !p.polite) return null;
      if (collision) {
        await tick(); // rollback
        p.signalingState = "stable";
        p.localOffer = null;
      }
      await tick(); // setRemoteDescription(offer)
      if (p.signalingState === "have-local-offer") {
        throw new Error("Called in wrong signalingState: have-local-offer");
      }
      p.signalingState = "have-remote-offer";
      p.remoteOffer = desc.sdp;
      p.remoteDescription = {};
      await tick(); // createAnswer
      if (p.signalingState !== "have-remote-offer") {
        throw new Error(`Called in wrong signalingState: ${p.signalingState}`);
      }
      const sdp = `answer:${p.remoteOffer}`;
      p.signalingState = "stable"; // setLocalDescription(answer)
      return { type: "answer", sdp };
    }),
    handleRemoteAnswer: jest.fn(async (peerId: string, desc: { sdp: string }) => {
      const p = pc(peerId);
      if (p.signalingState !== "have-local-offer") return false;
      await tick(); // setRemoteDescription(answer)
      if (desc.sdp !== `answer:${p.localOffer}`) throw new Error(M_LINES);
      p.signalingState = "stable";
      p.remoteDescription = {};
      p.localOffer = null;
      return true;
    }),
    rollbackNegotiation: jest.fn(async (peerId: string) => {
      const p = pc(peerId);
      await tick();
      p.signalingState = "stable";
      p.localOffer = null;
      p.remoteOffer = null;
    }),
    addIceCandidate: jest.fn(async () => undefined),
    canAttemptIceRestart: () => true,
    resetIceRestartAttempts: () => undefined,
    applyVideoSenderPolicy: async () => undefined,
    sendingKinds: () => ["audio", "video"],
    ensureReceiving: jest.fn(() => false),
    getConnectionStats: async () => null,
    applySendBudget: async () => undefined,
  };
  return w;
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
      ["b", { userId: "b" } as never],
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

function setup(self: string) {
  const webrtc = stateful();
  const sent: Array<{ to: string; data: Record<string, unknown> }> = [];
  let mesh: MeshSignaling | null = null;
  const crypto = {
    targetsFor: async (userId: string) => [{ userId, deviceId: `${userId}-dev` }],
    seal: async () => ({ frame: {}, refused: [] }),
    open: async () => ({ ok: false, reason: "not-for-this-device" }),
  };
  const open = (id: string) => {
    mesh = new MeshSignaling(
      id,
      new CallSessionStore(),
      () => crypto as never,
      async (to, _t, data) => {
        sent.push({ to, data });
      },
    );
    return mesh;
  };
  const signaling = {
    handOverToMesh: (_origin: string, id: string) => {
      const m = open(id);
      void m.partyJoined({ userId: "b", deviceId: "b-dev", joinSeq: 1 });
      return m;
    },
    startMesh: (id: string) => open(id),
    meshOf: (id: string) => (mesh?.callId === id ? mesh : null),
  };
  let current: Call | null = null;
  const host: MeshHost = {
    getUserId: () => self,
    getCurrentCall: () => current,
    setCurrentCall: c => {
      current = c;
    },
    updateCallState: s => {
      if (current) current.state = s;
    },
    emit: () => true,
    getWebRTCManager: () => webrtc as never,
    getSignaling: () => signaling as never,
    resolveUserProfile: async (id: string) => ({ displayName: id }),
    clearCallTimers: () => undefined,
  };
  const handler = new MeshCallHandler(host);
  live.push(handler);
  return {
    webrtc,
    sent,
    handler,
    signaling,
    seat: (c: Call) => {
      current = c;
    },
    frames: () =>
      sent.map(s => [s.to, s.data.type, s.data.offerSeq, s.data.answersOffer, s.data.sdp]),
  };
}

const live: MeshCallHandler[] = [];
beforeEach(() => jest.clearAllMocks());
afterEach(() => {
  for (const h of live.splice(0)) h.end();
  jest.useRealTimers();
});

const offerFrame = (from: string, joinSeq: number, sdp: string, offerSeq?: number) => ({
  from,
  data: {
    type: "call.mesh.offer",
    callId: "g1",
    senderId: from,
    joinSeq,
    sdp: JSON.stringify({ type: "offer", sdp }),
    ...(offerSeq === undefined ? {} : { offerSeq }),
  },
});
const answerFrame = (from: string, joinSeq: number, sdp: string, answersOffer?: number) => ({
  from,
  data: {
    type: "call.mesh.answer",
    callId: "g1",
    senderId: from,
    joinSeq,
    sdp: JSON.stringify({ type: "answer", sdp }),
    ...(answersOffer === undefined ? {} : { answersOffer }),
  },
});
const requestFrame = (from: string, joinSeq: number, extra: Record<string, unknown> = {}) => ({
  from,
  data: {
    type: "call.mesh.renegotiate",
    callId: "g1",
    senderId: from,
    joinSeq,
    kinds: ["audio", "video"],
    ...extra,
  },
});

/** "a" holds the call the 1:1 with "b" grew into; "c" joined (join 2) and offers to "a". */
async function answererOfC() {
  const t = setup("a");
  const origin = call();
  t.seat(origin);
  await t.handler.adoptFromDirect({ releaseToMesh: () => undefined }, origin, "g1", [], {
    self: 1,
    peer: 1,
  });
  await t.handler.partyJoined({ userId: "c", deviceId: "c-dev", joinSeq: 2 });
  return t;
}

/** "d" joined (join 2) and offers to "c", already in (join 1). */
async function offererToC() {
  const t = setup("d");
  const ring = call({
    callId: "g1",
    direction: CallDirection.INCOMING,
    mesh: { originCallId: null, ringConversationId: "dm", ringId: "r" },
  });
  t.seat(ring);
  await t.handler.startAsJoiner(ring, t.signaling.startMesh("g1"), 2, [
    { userId: "c", deviceId: "c-dev", joinSeq: 1 },
  ]);
  return t;
}

const failures = () =>
  (logger.warn as jest.Mock).mock.calls.filter(c => c[0] === "call.mesh.negotiation_step_failed");

describe("one party's frames, one at a time (the Pixel's failure)", () => {
  it("two offers back to back from one party get one answer each, in order", async () => {
    const t = await answererOfC();
    // Handed over the way CallManager does: nobody waits for the first.
    const first = t.handler.onFrame(offerFrame("c", 2, "c-first", 1));
    const second = t.handler.onFrame(offerFrame("c", 2, "c-camera", 2));
    await Promise.all([first, second]);
    await settle();
    expect(failures()).toEqual([]);
    expect(t.frames()).toEqual([
      ["c", "call.mesh.answer", undefined, 1, expect.stringContaining("answer:c-first")],
      ["c", "call.mesh.answer", undefined, 2, expect.stringContaining("answer:c-camera")],
    ]);
    expect(t.webrtc.pcs.get("c")?.signalingState).toBe("stable");
  });

  it("an offer carries its number on the wire: one without it is no group call event", async () => {
    // The pair frames are `group.*` call events; `offer_seq` and `answers_offer` are
    // required, so an answer to an offer that named no number cannot be sent at all.
    const { toMeshEvent } = await import("@/calling/mesh/MeshSignaling");
    const { encodeCallEvent, CallEventError } = await import("@/data/crypto/v2/callEvent");
    const event = toMeshEvent("g1", 0, { type: "call.mesh.answer", joinSeq: 2, sdp: "{}" });
    expect(() => encodeCallEvent(event)).toThrow(CallEventError);
  });
});

describe("this phone's offers, one out at a time (the iPhone's failure)", () => {
  it("two wishes to renegotiate at once make one offer, not two", async () => {
    const t = await offererToC();
    await t.handler.onFrame(answerFrame("c", 1, "answer:offer#1", 1));
    expect(t.webrtc.pcs.get("c")?.signalingState).toBe("stable");
    // The camera added and the answerer's request, as on the device: two
    // `negotiationneeded` at once.
    t.webrtc.emit("negotiation:needed", { peerId: "c" });
    t.webrtc.emit("negotiation:needed", { peerId: "c" });
    await settle();
    const offers = t.frames().filter(f => f[1] === "call.mesh.offer");
    expect(offers.map(f => f[2])).toEqual([1, 2]);
    expect(t.webrtc.renegotiate).toHaveBeenCalledTimes(1);
    // Its answer lands on the offer it was made for.
    await t.handler.onFrame(answerFrame("c", 1, "answer:offer#2", 2));
    expect(failures()).toEqual([]);
    expect(t.webrtc.pcs.get("c")?.signalingState).toBe("stable");
  });

  it("an answer to an older offer is never applied to the newer one", async () => {
    const t = await offererToC();
    // The answerer gave up on the first exchange and asks for a fresh offer:
    // this side's first offer is taken back, the second goes out.
    await t.handler.onFrame(requestFrame("c", 1, { recover: true }));
    expect(t.webrtc.rollbackNegotiation).toHaveBeenCalledWith("c");
    expect(t.frames().map(f => [f[1], f[2]])).toEqual([
      ["call.mesh.offer", 1],
      ["call.mesh.offer", 2],
    ]);
    // The answer to the first one arrives late.
    await t.handler.onFrame(answerFrame("c", 1, "answer:offer#1", 1));
    expect(t.webrtc.handleRemoteAnswer).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(
      "call.mesh.answer_for_another_offer",
      expect.objectContaining({ answersOffer: 1, outstanding: 2 }),
    );
    expect(t.webrtc.pcs.get("c")?.signalingState).toBe("have-local-offer");
    await t.handler.onFrame(answerFrame("c", 1, "answer:offer#2", 2));
    expect(failures()).toEqual([]);
    expect(t.webrtc.pcs.get("c")?.signalingState).toBe("stable");
  });
});

describe("glare: both sides offer at once", () => {
  it("the impolite side ignores the colliding offer; its own offer is answered", async () => {
    const t = await offererToC();
    expect(t.webrtc.pcs.get("c")?.polite).toBe(false);
    await t.handler.onFrame(offerFrame("c", 1, "c-restart", 1));
    expect(t.frames().map(f => f[1])).toEqual(["call.mesh.offer"]);
    expect(logger.info).toHaveBeenCalledWith(
      "call.mesh.colliding_offer_ignored",
      expect.objectContaining({ offerSeq: 1, outstanding: 1 }),
    );
    await t.handler.onFrame(answerFrame("c", 1, "answer:offer#1", 1));
    expect(failures()).toEqual([]);
    expect(t.webrtc.pcs.get("c")?.signalingState).toBe("stable");
  });

  it("glare: the polite side rolls its offer back and answers theirs", async () => {
    const t = await answererOfC();
    await t.handler.onFrame(offerFrame("c", 2, "c-first", 1));
    expect(t.webrtc.pcs.get("c")?.polite).toBe(true);
    jest.useFakeTimers();
    // Not connected yet: the answerer is the side that restarts (meshTopology).
    t.webrtc.emit("connection:state_changed", { peerId: "c", state: "disconnected" });
    await jest.advanceTimersByTimeAsync(ICE_RESTART_DELAY_MS);
    await settle();
    expect(t.frames().map(f => [f[1], f[2]])).toEqual([
      ["call.mesh.answer", undefined],
      ["call.mesh.offer", 1],
    ]);
    // Their offer crosses ours.
    await t.handler.onFrame(offerFrame("c", 2, "c-restart", 2));
    expect(t.frames().at(-1)).toEqual([
      "c",
      "call.mesh.answer",
      undefined,
      2,
      expect.stringContaining("answer:c-restart"),
    ]);
    expect(logger.info).toHaveBeenCalledWith(
      "call.mesh.own_offer_rolled_back",
      expect.objectContaining({ rolledBack: 1, restart: true }),
    );
    // A late answer to the offer rolled back is not applied to anything.
    await t.handler.onFrame(answerFrame("c", 2, "answer:offer#1", 1));
    expect(t.webrtc.handleRemoteAnswer).not.toHaveBeenCalled();
    expect(failures()).toEqual([]);
    expect(t.webrtc.pcs.get("c")?.signalingState).toBe("stable");
  });
});

describe("a step that fails", () => {
  it("a step that fails is said by name and the offerer offers afresh", async () => {
    const t = await offererToC();
    // A build without numbers answers an offer this side no longer has out.
    await t.handler.onFrame(answerFrame("c", 1, "answer:offer#0"));
    await settle();
    expect(failures()).toEqual([
      [
        "call.mesh.negotiation_step_failed",
        expect.objectContaining({
          step: "call.mesh.answer",
          signalingState: "have-local-offer",
          stalled: false,
          error: expect.stringContaining("order of m-lines"),
        }),
      ],
    ]);
    expect(t.webrtc.rollbackNegotiation).toHaveBeenCalledWith("c");
    expect(t.frames().map(f => [f[1], f[2]])).toEqual([
      ["call.mesh.offer", 1],
      ["call.mesh.offer", 2],
    ]);
    await t.handler.onFrame(answerFrame("c", 1, "answer:offer#2", 2));
    expect(t.webrtc.pcs.get("c")?.signalingState).toBe("stable");
  });

  it("an answerer that keeps failing asks again, then gives the pair up", async () => {
    const t = await answererOfC();
    t.webrtc.handleRemoteOffer.mockImplementation(async (peerId: string) => {
      t.webrtc.pcs.get(peerId)!.signalingState = "have-remote-offer";
      throw new Error("Called in wrong signalingState: stable");
    });
    for (let i = 1; i <= MESH_NEGOTIATION_MAX_RECOVERIES; i++) {
      await t.handler.onFrame(offerFrame("c", 2, `c-${i}`, i));
      await settle();
    }
    expect(t.frames().map(f => [f[1], f[3] ?? null])).toEqual(
      Array.from({ length: MESH_NEGOTIATION_MAX_RECOVERIES }, () => [
        "call.mesh.renegotiate",
        null,
      ]),
    );
    expect(t.sent.every(s => s.data.type !== "call.mesh.renegotiate" || s.data.recover)).toBe(true);
    expect(t.webrtc.closed).toEqual([]);
    await t.handler.onFrame(offerFrame("c", 2, "c-last", 9));
    await settle();
    expect(logger.warn).toHaveBeenCalledWith("call.mesh.negotiation_gave_up", expect.anything());
    expect(t.webrtc.closed).toEqual(["c"]);
    expect(t.handler.pairCount()).toBe(1);
  });
});

describe("the lane", () => {
  it("steps run one at a time, in order, and a failure does not stop the lane", async () => {
    const failed = jest.fn();
    const lane = new MeshNegotiation(failed);
    const log: string[] = [];
    const step =
      (name: string, fail = false) =>
      async () => {
        log.push(`${name}:start`);
        await tick();
        log.push(`${name}:end`);
        if (fail) throw new Error(name);
      };
    await Promise.all([
      lane.run("c", "one", step("one")),
      lane.run("c", "two", step("two", true)),
      lane.run("c", "three", step("three")),
    ]);
    expect(log).toEqual([
      "one:start",
      "one:end",
      "two:start",
      "two:end",
      "three:start",
      "three:end",
    ]);
    expect(failed).toHaveBeenCalledWith("c", "two", expect.any(Error));
  });

  it("a step that never settles is failed past the bound, and the lane goes on", async () => {
    const failed = jest.fn();
    const lane = new MeshNegotiation(failed, 20);
    void lane.run("c", "hung", () => new Promise<void>(() => undefined));
    let ran = false;
    await lane.run("c", "next", async () => {
      ran = true;
    });
    expect(ran).toBe(true);
    expect(failed).toHaveBeenCalledWith("c", "hung", expect.any(MeshNegotiationStalledError));
  });
});
