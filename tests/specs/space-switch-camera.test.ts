/**
 * A Space (SFU) and a 1:1 call flip the camera through the same function, on
 * the stream the call owns, in place: no track is added, removed or replaced.
 * Mocks follow call-deferred-video.test.ts.
 */
const mockWebrtcStream: { current: unknown } = { current: null };
jest.mock("@/calling/managers/WebRTCManager", () => ({
  WebRTCManager: class {
    on() {}
    getLocalStream() {
      return mockWebrtcStream.current;
    }
    cleanup() {}
  },
  ensureMediaPermissions: async () => true,
}));
jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => ({}) }));
jest.mock("@/state/stores/authStore", () => ({ authStore: { getState: () => ({}) } }));
jest.mock("@/calling/managers/CallSignaling", () => ({
  CallSignaling: class {},
  sendBestEffort: (_s: string, p?: Promise<void>) => p?.catch(() => undefined),
}));
jest.mock("@/calling/audio/CallAudioController", () => ({ CallAudioController: class {} }));
jest.mock("@/calling/services/CallHistoryService", () => ({ deriveStatus: () => "COMPLETED" }));
jest.mock("@/infrastructure/turn", () => ({ TurnUnavailableError: class extends Error {} }));
jest.mock("@/calling/native/CallKeepService", () => {
  const noop = () => undefined;
  const keep = new Proxy({}, { get: () => noop });
  return { getCallKeepService: () => keep };
});
jest.mock("expo-audio", () => ({
  getRecordingPermissionsAsync: async () => ({ status: "granted" }),
  requestRecordingPermissionsAsync: async () => ({ status: "granted" }),
}));
jest.mock("expo-image-picker", () => ({
  getCameraPermissionsAsync: async () => ({ status: "granted" }),
  requestCameraPermissionsAsync: async () => ({ status: "granted" }),
}));
jest.mock("@/auth/getAuthToken", () => ({ getAuthToken: async () => null }));
jest.mock("react-native-webrtc", () => ({
  MediaStream: class {},
  RTCPeerConnection: class {},
  RTCSessionDescription: class {},
  RTCIceCandidate: class {},
  mediaDevices: { getUserMedia: jest.fn() },
}));

import { getCallManager, resetCallManager } from "@/calling/managers/CallManager";
import { CallState, CallType } from "@/calling/types/CallTypes";

function camera() {
  const track = {
    readyState: "live",
    enabled: true,
    settings: { facingMode: "user", deviceId: "1", width: 1280, height: 720, frameRate: 24 },
    getSettings: () => ({ ...track.settings }),
    applyConstraints: jest.fn(async (c: Record<string, unknown>) => {
      track.settings = { ...track.settings, ...c };
    }),
  };
  return track;
}

function manager() {
  return getCallManager({
    userId: "me",
    turnService: () => ({ getWebRTCConfig: async () => ({}) }) as never,
    hasInfra: () => true,
  } as never);
}

afterEach(() => resetCallManager());

it("flips a Space's camera on the SFU's own track, with nothing added or replaced", async () => {
  const m = manager();
  m.setCurrentCall({
    callId: "s1",
    callType: CallType.GROUP_VIDEO,
    isGroupCall: true,
    state: CallState.CONNECTED,
  } as never);
  const track = camera();
  const other = jest.fn();
  m.setSFUClient({
    getLocalStream: () => ({ getVideoTracks: () => [track] }),
    leaveRoom: async () => undefined,
    cleanup: () => undefined,
    addTrack: other,
    removeTrack: other,
    replaceTrack: other,
    createOffer: other,
  } as never);

  // MUTATION: switch only via the 1:1 WebRTCManager — this throws "no local video track".
  expect(await m.switchCamera()).toBe("environment");
  expect(track.applyConstraints).toHaveBeenCalledTimes(1);
  expect(other).not.toHaveBeenCalled();
});

it("flips a 1:1 call's camera through the same function", async () => {
  const m = manager();
  m.setCurrentCall({ callId: "c1", callType: CallType.VIDEO, state: CallState.CONNECTED } as never);
  const track = camera();
  mockWebrtcStream.current = { getVideoTracks: () => [track] };
  m.setWebRTCManager(new (jest.requireMock("@/calling/managers/WebRTCManager").WebRTCManager)());
  expect(await m.switchCamera()).toBe("environment");
  expect(await m.switchCamera()).toBe("user");
});

it("rejects when the call has no camera", async () => {
  const m = manager();
  m.setCurrentCall({ callId: "c2", callType: CallType.AUDIO, state: CallState.CONNECTED } as never);
  await expect(m.switchCamera()).rejects.toThrow("no local video track");
});
