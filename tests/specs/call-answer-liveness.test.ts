/**
 * A lock-screen answer proves the signaling
 * socket alive before it answers.
 *
 * A phone that slept can hold a socket Android already killed: the claim, the
 * SDP answer and the first candidates went into it and were lost. acceptCall
 * now asks the socket for a verdict, bounded, before the claim; a socket it
 * cannot prove delays nothing past the bound and is logged.
 *
 * Runs the REAL P2PCallHandler; WebRTC and the native bridges are fakes.
 */
jest.mock("@/calling/managers/WebRTCManager", () => ({
  WebRTCManager: class {},
  ensureMediaPermissions: async () => true,
}));
jest.mock("@/calling/native/CallKeepService", () => {
  const keep = new Proxy({}, { get: () => () => undefined });
  return { getCallKeepService: () => keep };
});
jest.mock("@/calling/managers/CallSignaling", () => ({ sendBestEffort: () => undefined }));
jest.mock("@/calling/services/CallHistoryService", () => ({ deriveStatus: () => "COMPLETED" }));
jest.mock("@/infrastructure/turn", () => ({ TurnUnavailableError: class extends Error {} }));
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => ({}) }));
jest.mock("@/state/stores/authStore", () => ({ authStore: { getState: () => ({}) } }));
jest.mock("@/calling/audio/CallAudioController", () => ({ CallAudioController: class {} }));
jest.mock("expo-audio", () => ({}));
jest.mock("expo-image-picker", () => ({}));
jest.mock("@/auth/getAuthToken", () => ({ getAuthToken: async () => null }));
jest.mock("react-native-webrtc", () => ({
  MediaStream: class {},
  RTCPeerConnection: class {},
  RTCSessionDescription: class {},
  RTCIceCandidate: class {},
  mediaDevices: { getUserMedia: jest.fn() },
}));

import { getCallManager, resetCallManager } from "@/calling/managers/CallManager";
import { P2PCallHandler } from "@/calling/managers/handlers/P2PCallHandler";
import { CallState, CallType } from "@/calling/types/CallTypes";
import { logger } from "@/infrastructure/logger";

const BOUND_MS = 4000;

function setup() {
  const call = {
    callId: "c1",
    conversationId: "dm-1",
    callerId: "peer",
    callType: CallType.AUDIO,
    state: CallState.RINGING,
  };
  const order: string[] = [];
  let verdict!: (alive: boolean) => void;
  const webrtc = {
    createPeerConnection: async () => undefined,
    setRemoteDescription: async () => undefined,
  };
  let current: typeof call | null = call;
  const manager = {
    getCurrentCall: () => current,
    clearRingTimeout: () => undefined,
    startRingTimeout: () => undefined,
    getTurnService: () => ({ ensureFresh: async () => ({ ok: true }) }),
    updateCallState: (s: CallState) => {
      order.push(`state:${s}`);
      call.state = s;
    },
    proveSignalingAlive: jest.fn((ms: number) => {
      order.push(`prove:${ms}`);
      return new Promise<boolean>(r => (verdict = r));
    }),
    claimAnswer: jest.fn(async () => {
      order.push("claim");
      return false; // the claim lost: acceptCall stops after sendAnswer's check
    }),
    getSignaling: () => ({ setPeer: () => undefined }),
    getWebRTCManager: () => webrtc,
    emit: () => true,
    endCallInternal: async () => undefined,
  };
  const handler = new P2PCallHandler(manager as never);
  return {
    handler,
    manager,
    order,
    call,
    end: () => (current = null),
    answer: (alive: boolean) => verdict(alive),
  };
}

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});
beforeEach(() => jest.clearAllMocks());

it("sends the claim only after the socket is proved", async () => {
  const t = setup();
  const accepting = t.handler.acceptCall("c1");
  await new Promise(r => setImmediate(r));
  expect(t.order).toEqual([`prove:${BOUND_MS}`]);
  expect(t.manager.claimAnswer).not.toHaveBeenCalled();

  t.answer(true);
  await accepting;
  expect(t.order).toEqual([`prove:${BOUND_MS}`, "state:CONNECTING", "claim"]);
  expect(logger.warn).not.toHaveBeenCalledWith("call.answer_socket_unproven", expect.anything());
});

it("still answers when the socket cannot be proved, and says so", async () => {
  const t = setup();
  const accepting = t.handler.acceptCall("c1");
  await new Promise(r => setImmediate(r));

  t.answer(false);
  await accepting;

  expect(t.manager.claimAnswer).toHaveBeenCalled();
  expect(logger.warn).toHaveBeenCalledWith("call.answer_socket_unproven", { callId: "c1" });
});

it("is asked before the transition to CONNECTING, so the 20 s deadline does not lose its time", async () => {
  const t = setup();
  const accepting = t.handler.acceptCall("c1");
  await new Promise(r => setImmediate(r));
  // MUTATION: the proof after updateCallState(CONNECTING) — the state is already set here.
  expect(t.call.state).toBe(CallState.RINGING);
  t.answer(true);
  await accepting;
});

it("sends nothing for a call that ended during the proof", async () => {
  const t = setup();
  const accepting = t.handler.acceptCall("c1");
  await new Promise(r => setImmediate(r));
  t.end();
  t.answer(true);
  await accepting;
  expect(t.manager.claimAnswer).not.toHaveBeenCalled();
});

describe("two accepts of one call (CallKit plus an in-app tap)", () => {
  afterEach(() => resetCallManager());

  it("run one proof and one accept, the second joining the first", async () => {
    const manager = getCallManager({
      userId: "me",
      turnService: () => ({ ensureFresh: async () => ({ ok: true }) }) as never,
      hasInfra: () => true,
    } as never);
    manager.setCurrentCall({
      callId: "c1",
      conversationId: "dm-1",
      callerId: "peer",
      callType: CallType.AUDIO,
      state: CallState.RINGING,
      direction: "INCOMING",
      isGroupCall: false,
    } as never);
    let verdict!: (alive: boolean) => void;
    const prove = jest
      .spyOn(manager, "proveSignalingAlive")
      .mockImplementation(() => new Promise<boolean>(r => (verdict = r)));
    jest.spyOn(manager, "claimAnswer").mockResolvedValue(false);

    const first = manager.acceptCall("c1");
    const second = manager.acceptCall("c1");
    await new Promise(r => setImmediate(r));

    // MUTATION: no `accepting` join in CallManager.acceptCall — two proofs.
    expect(second).toBe(first);
    expect(prove).toHaveBeenCalledTimes(1);
    verdict(true);
    await first.catch(() => undefined); // what follows the proof is not under test
  });
});
