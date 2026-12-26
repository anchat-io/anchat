/**
 * iOS: nothing of the Android system-call line runs. CallKit owns the call and the hold of a
 * phone call there; the shared call handlers tell nothing and wait for nothing, and an answer
 * reaches CONNECTING by the same steps, in the same order, as before.
 *
 * Runs the REAL SystemCall entry (TypeScript and Jest read the iOS one), the REAL
 * P2PCallHandler on a fake manager and the REAL GroupCallHandler.
 */
jest.mock("@/calling/managers/WebRTCManager", () => ({
  WebRTCManager: class {},
  ensureMediaPermissions: async () => true,
  ensureMicrophonePermission: async () => true,
  ensureCameraPermission: async () => true,
}));
jest.mock("@/calling/native/CallKeepService", () => {
  const keep = new Proxy({}, { get: () => () => undefined });
  return { getCallKeepService: () => keep };
});
jest.mock("@/calling/managers/CallSignaling", () => ({ sendBestEffort: () => undefined }));
jest.mock("@/calling/services/CallHistoryService", () => ({ deriveStatus: () => "COMPLETED" }));
jest.mock("@/infrastructure/turn", () => ({ TurnUnavailableError: class extends Error {} }));
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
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
const mockStartSpace = jest.fn(async () => undefined);
jest.mock("@/core/use-cases/spaces", () => ({
  ...jest.requireActual("@/core/use-cases/spaces"),
  startSpace: () => mockStartSpace(),
}));

import { getSystemCall } from "@/calling/native/SystemCall";
import { P2PCallHandler } from "@/calling/managers/handlers/P2PCallHandler";
import { GroupCallHandler } from "@/calling/managers/handlers/GroupCallHandler";
import { CallState, CallType, type Call } from "@/calling/types/CallTypes";

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

const begin = jest.spyOn(getSystemCall(), "begin");

it("is not supported, and nothing is ever told", () => {
  expect(getSystemCall().supported).toBe(false);
  expect(() =>
    getSystemCall().begin("c1", "answering", { video: false, speaker: false }),
  ).toThrow();
  begin.mockClear();
});

it("an answer reaches CONNECTING by the same steps as before, telling nothing", async () => {
  const call = {
    callId: "c1",
    conversationId: "dm-1",
    callerId: "peer",
    callType: CallType.AUDIO,
    state: CallState.RINGING,
  };
  const order: string[] = [];
  const manager = {
    getCurrentCall: () => call,
    clearRingTimeout: () => order.push("clearRingTimeout"),
    startRingTimeout: () => undefined,
    getTurnService: () => ({
      ensureFresh: async () => {
        order.push("turn");
        return { ok: true };
      },
    }),
    updateCallState: (s: CallState) => {
      order.push(`state:${s}`);
      call.state = s;
    },
    proveSignalingAlive: async () => {
      order.push("prove");
      return true;
    },
    claimAnswer: async () => {
      order.push("claim");
      return false;
    },
    getSignaling: () => ({ setPeer: () => undefined }),
    getWebRTCManager: () => ({
      createPeerConnection: async () => undefined,
      setRemoteDescription: async () => undefined,
    }),
    emit: () => true,
    endCallInternal: async () => undefined,
  };
  await new P2PCallHandler(manager as never).acceptCall("c1");
  // MUTATION: the line begun without asking `supported` — iOS throws at the answer.
  expect(order).toEqual([
    "turn",
    "prove",
    "clearRingTimeout",
    `state:${CallState.CONNECTING}`,
    "claim",
  ]);
  expect(begin).not.toHaveBeenCalled();
});

it("a placed call and a Space tell nothing either", async () => {
  const placed: string[] = [];
  const manager = {
    isInCall: () => false,
    blocksUser: async () => false,
    blocksCallsOf: async () => false,
    unblockInFlight: async () => null,
    getUserId: () => "me",
    getDisplayName: () => "Me",
    getAvatarUrl: () => undefined,
    resolveUserProfile: async () => ({}),
    createCallObject: (o: Record<string, unknown>) => ({ ...o, state: CallState.IDLE }) as never,
    setCurrentCall: () => placed.push("paint"),
    updateCallState: () => undefined,
    getCurrentCall: () => null,
    getTurnService: () => ({ ensureFresh: () => new Promise(() => undefined) }),
    getSignaling: () => ({}),
    isLive: (_c: Call) => false,
    getSpaceDeps: () => ({}),
    emit: () => true,
  };
  await new P2PCallHandler(manager as never).initiateCall("dm-1", "bob", CallType.AUDIO);
  await new GroupCallHandler(manager as never).initiateGroupCall("grp-1");
  expect(placed).toEqual(["paint", "paint"]);
  expect(begin).not.toHaveBeenCalled();
});
