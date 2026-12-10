/**
 * A remote video shows as soon as its track is live (regression): a 1:1 call escalated, a third phone joined, and the newcomer saw
 * nobody while the media flowed — until any party toggled a camera.
 *
 * The call screen draws a mesh call from a SNAPSHOT of its people taken at each
 * `call:participant_joined` / `_left` / `call:state_changed` (GlobalCallOverlay's
 * syncMeshTiles, `meshTilesOf`). A stream proved the party's camera on by
 * mutating the participant and was told only as `call:remote_stream`: when the
 * media landed after the pair's last status change, the snapshot kept "camera
 * off". And a joiner's stream that came before its tile existed (the tile waits
 * on the local profile read) was lost: the tile was born "off".
 *
 * The REAL MeshCallHandler (MeshScreen, MeshMedia, MeshPairs, MeshSignaling) over
 * a fake WebRTC manager; tiles are taken exactly as the overlay takes them.
 *
 * MUTATIONS (each fails the named case):
 *   - onRemoteStream not telling the change (no participant_joined) → "a stream that arrives after the pair connected shows the camera on", "a video track added to the stream already held shows the camera on"
 *   - the tile born without the stream already held (no streamOf) → "a newcomer's tile is there before its stream, and its stream shows its camera on"
 *   - the held stream not dropped when its party leaves               → "a party that leaves takes its held stream with it"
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
import { meshTilesOf, type MeshTile } from "@/calling/mesh/meshParticipants";
import { MeshSignaling } from "@/calling/mesh/MeshSignaling";
import { CallSessionStore } from "@/core/use-cases/calls/callSessions";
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

const TILE_EVENTS = new Set([
  "call:participant_joined",
  "call:participant_left",
  "call:state_changed",
]);

function setup(self = "a") {
  const webrtc = fakeWebRTC();
  let mesh: MeshSignaling | null = null;
  const crypto = scriptedCrypto();
  const open = (id: string, store: CallSessionStore) => {
    mesh = new MeshSignaling(
      id,
      store,
      () => crypto as never,
      async () => undefined,
    );
    return mesh;
  };
  const signaling = {
    handOverToMesh: jest.fn((_origin: string, id: string) => {
      const m = open(id, new CallSessionStore());
      void m.partyJoined({ userId: "b", deviceId: "b-dev", joinSeq: 1 });
      return m;
    }),
    startMesh: (id: string) => open(id, new CallSessionStore()),
    meshOf: (id: string) => (mesh?.callId === id ? mesh : null),
  };
  let current: Call | null = null;
  const tiles: MeshTile[][] = [];
  const profileGates = new Map<string, Promise<void>>();
  const host: MeshHost = {
    getUserId: () => self,
    getCurrentCall: () => current,
    setCurrentCall: c => {
      current = c;
    },
    updateCallState: s => {
      if (current) current.state = s;
    },
    emit: (event: string, ...args: unknown[]) => {
      if (TILE_EVENTS.has(event)) {
        const { call } = args[0] as { call: Call | null };
        if (call?.mesh) tiles.push(meshTilesOf(call, self));
      }
      return true;
    },
    getWebRTCManager: () => webrtc as never,
    getSignaling: () => signaling as never,
    resolveUserProfile: async (id: string) => {
      await profileGates.get(id);
      return { displayName: id.toUpperCase() };
    },
    clearCallTimers: jest.fn(),
  };
  const handler = new MeshCallHandler(host);
  live.push(handler);
  const origin = call();
  current = origin;
  return { webrtc, handler, tiles, profileGates, origin };
}

const flush = () => new Promise(r => setImmediate(r));
const live: MeshCallHandler[] = [];
afterEach(() => {
  for (const h of live.splice(0)) h.end();
});

/** A remote stream as react-native-webrtc hands it: one object, tracks added to it. */
function remoteStream(video: boolean) {
  const tracks: Array<{ kind: string; id: string }> = [{ kind: "audio", id: "a1" }];
  if (video) tracks.push({ kind: "video", id: "v1" });
  return {
    getVideoTracks: () => tracks.filter(t => t.kind === "video"),
    getAudioTracks: () => tracks.filter(t => t.kind === "audio"),
    addVideo: () => tracks.push({ kind: "video", id: "v1" }),
  };
}

/** The newest snapshot's tile of `userId`, as the grid draws it. */
const tileOf = (tiles: MeshTile[][], userId: string) =>
  tiles.at(-1)?.find(t => t.userId === userId);

async function escalatedWithJoiner() {
  const t = setup();
  await t.handler.adoptFromDirect({ releaseToMesh: () => undefined }, t.origin, "g1", [], {
    self: 1,
    peer: 1,
  });
  await t.handler.partyJoined({ userId: "c", deviceId: "c-dev", joinSeq: 2 });
  await flush();
  return t;
}

describe("a remote video shows as soon as its track is live", () => {
  it("a stream that arrives after the pair connected shows the camera on", async () => {
    const t = await escalatedWithJoiner();
    t.webrtc.emit("connection:state_changed", { peerId: "c", state: "connected" });
    await flush();
    expect(tileOf(t.tiles, "c")?.isVideoEnabled).toBe(false);
    // The media lands after the last status change: nothing else will re-read c.
    t.webrtc.emit("track:added", { peerId: "c", track: {}, stream: remoteStream(true) });
    expect(tileOf(t.tiles, "c")?.isVideoEnabled).toBe(true);
  });

  it("a video track added to the stream already held shows the camera on", async () => {
    const t = await escalatedWithJoiner();
    const stream = remoteStream(false);
    t.webrtc.emit("track:added", { peerId: "c", track: {}, stream });
    expect(tileOf(t.tiles, "c")?.isVideoEnabled).toBe(false);
    stream.addVideo();
    t.webrtc.emit("track:added", { peerId: "c", track: {}, stream });
    expect(tileOf(t.tiles, "c")?.isVideoEnabled).toBe(true);
  });

  it("a newcomer's tile is there before its stream, and its stream shows its camera on", async () => {
    const t = setup();
    await t.handler.adoptFromDirect({ releaseToMesh: () => undefined }, t.origin, "g1", [], {
      self: 1,
      peer: 1,
    });
    let profile!: () => void;
    t.profileGates.set("d", new Promise<void>(r => (profile = r)));
    await t.handler.partyJoined({ userId: "d", deviceId: "d-dev", joinSeq: 3 });
    // No media-state frame from d yet, and its name not read: its tile is there already,
    // with no name, before any pair of d's (a pair never exists without its tile).
    expect(tileOf(t.tiles, "d")).toMatchObject({ userId: "d", displayName: undefined });
    t.webrtc.emit("track:added", { peerId: "d", track: {}, stream: remoteStream(true) });
    expect(tileOf(t.tiles, "d")).toMatchObject({ userId: "d", isVideoEnabled: true });
    profile();
    await flush();
    // The name is filled in; the camera stays as its stream proved it.
    expect(tileOf(t.tiles, "d")?.displayName).toBeDefined();
    expect(tileOf(t.tiles, "d")).toMatchObject({ userId: "d", isVideoEnabled: true });
  });

  it("a party that leaves takes its held stream with it", async () => {
    const t = setup();
    await t.handler.adoptFromDirect({ releaseToMesh: () => undefined }, t.origin, "g1", [], {
      self: 1,
      peer: 1,
    });
    let profile!: () => void;
    t.profileGates.set("d", new Promise<void>(r => (profile = r)));
    await t.handler.partyJoined({ userId: "d", deviceId: "d-dev", joinSeq: 3 });
    t.webrtc.emit("track:added", { peerId: "d", track: {}, stream: remoteStream(true) });
    await t.handler.partyLeft("d", true, null);
    // Rung again: its old stream is no proof of a camera now.
    t.profileGates.set("d", new Promise<void>(r => (profile = r)));
    await t.handler.partyJoined({ userId: "d", deviceId: "d-dev", joinSeq: 4 });
    profile();
    await flush();
    expect(tileOf(t.tiles, "d")).toMatchObject({ userId: "d", isVideoEnabled: false });
  });
});
