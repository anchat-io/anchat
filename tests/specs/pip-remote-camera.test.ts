/**
 * The Android picture-in-picture window shows the other side's avatar while
 * their camera is off, in a 1:1 call and in a mesh call alike (a mesh call of two, the iPhone turned its camera off, and the PiP
 * kept its last frame, frozen).
 *
 * The native window draws video whenever the stream it is handed resolves a
 * video track; a camera turned off keeps its track. So what it is handed is a
 * stream only while the shown party's camera is on (PipVideoSource), from the
 * same events the call screen draws from, on the REAL CallManager.
 *
 * MUTATIONS (each fails the named case):
 *   - PipVideoSource hands the stream whatever the camera  → "a camera turned off hands the window nothing…"
 *   - speaking() hands the speaker's stream with the camera off → "the speaker is shown only with the camera on"
 *   - forget() keeps the party who left                     → "a party who leaves gives the window to another"
 *   - CallManager not listening to call:participant_joined → "CallManager: the 1:1 path …", "CallManager: a mesh of two …"
 */

// toStrictEqual throughout: toEqual reads [x] as equal to [x, undefined], and
// "the window was handed nothing" is exactly the undefined at the end.
const handed: (string | undefined)[] = [];
jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => ({}) }));
jest.mock("@/state/stores/authStore", () => ({ authStore: { getState: () => ({}) } }));
jest.mock("@/calling/managers/CallSignaling", () => ({
  CallSignaling: class {},
  sendBestEffort: (_s: string, p?: Promise<void>) => p?.catch(() => undefined),
}));
jest.mock("@/calling/audio/CallAudioController", () => ({ CallAudioController: class {} }));
jest.mock("@/calling/services/CallHistoryService", () => ({ deriveStatus: () => "FAILED" }));
jest.mock("@/infrastructure/turn", () => ({ TurnUnavailableError: class extends Error {} }));
jest.mock("@/calling/native/CallKeepService", () => {
  const noop = () => undefined;
  const keep = new Proxy(
    {},
    {
      get: (_t, name) => (name === "updatePipStream" ? (url?: string) => handed.push(url) : noop),
    },
  );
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
jest.mock("react-native-webrtc", () => ({
  MediaStream: class {},
  RTCPeerConnection: class {},
  RTCSessionDescription: class {},
  RTCIceCandidate: class {},
  mediaDevices: {},
}));

import { PipVideoSource } from "@/calling/media/pipVideoSource";
import { CallManager } from "@/calling/managers/CallManager";

function source() {
  const sent: (string | undefined)[] = [];
  return { pip: new PipVideoSource(url => sent.push(url)), sent };
}

describe("PipVideoSource", () => {
  it("a camera turned off hands the window nothing (the avatar); on again, the stream", () => {
    const { pip, sent } = source();
    pip.stream("bob", "tag-bob", true);
    expect(sent).toStrictEqual(["tag-bob"]);
    pip.video("bob", false);
    expect(sent).toStrictEqual(["tag-bob", undefined]);
    expect(pip.current()).toBeUndefined();
    pip.video("bob", true);
    expect(sent).toStrictEqual(["tag-bob", undefined, "tag-bob"]);
  });

  it("the speaker is shown only with the camera on", () => {
    const { pip, sent } = source();
    pip.stream("bob", "tag-bob", true);
    pip.stream("carol", "tag-carol", true);
    pip.video("bob", false);
    sent.length = 0;
    // Bob speaks, camera off: the window shows Bob — his avatar, never his
    // last frame.
    pip.speaking("bob");
    expect(sent).toStrictEqual([undefined]);
    pip.speaking("carol");
    expect(sent).toStrictEqual([undefined, "tag-carol"]);
  });

  it("a stream without a video track proves nothing: unknown is not on", () => {
    const { pip } = source();
    pip.stream("bob", "tag-bob", false);
    expect(pip.current()).toBeUndefined();
  });

  it("a party who leaves gives the window to another", () => {
    const { pip, sent } = source();
    pip.stream("bob", "tag-bob", true);
    pip.stream("carol", "tag-carol", true);
    pip.forget("carol");
    expect(sent.at(-1)).toBe("tag-bob");
    pip.forget("bob");
    expect(sent.at(-1)).toBeUndefined();
  });

  it("reset holds nothing, and the next call is handed its stream", () => {
    const { pip, sent } = source();
    pip.stream("bob", "tag-bob", true);
    pip.reset();
    expect(pip.current()).toBeUndefined();
    pip.stream("bob", "tag-bob", true);
    expect(sent).toStrictEqual(["tag-bob", "tag-bob"]);
  });
});

const stream = (tag: string, video: boolean) => ({
  toURL: () => tag,
  getVideoTracks: () => (video ? [{}] : []),
});

function manager() {
  handed.length = 0;
  return new CallManager({
    userId: "me",
    turnService: () => ({}) as never,
    rpc: () => ({ invoke: jest.fn() }) as never,
    hasInfra: () => true,
    spaces: () => ({ rpc: { invoke: jest.fn() } }),
  } as never);
}

describe("CallManager: what the native window is handed", () => {
  it("CallManager: the 1:1 path — the peer's camera off shows their avatar", () => {
    const m = manager();
    m.emit("call:remote_stream", { userId: "i131", stream: stream("tag-i131", true) });
    m.emit("call:participant_joined", {
      call: null,
      participant: { userId: "i131", isVideoEnabled: false },
    });
    expect(handed).toStrictEqual(["tag-i131", undefined]);
  });

  it("CallManager: a mesh of two — speaking with the camera off keeps the avatar", () => {
    const m = manager();
    m.emit("call:remote_stream", { userId: "i131", stream: stream("tag-i131", true) });
    m.emit("call:participant_joined", {
      call: null,
      participant: { userId: "i131", isVideoEnabled: false },
    });
    m.emit("call:participant_speaking", { userId: "i131", isSpeaking: true, audioLevel: 0.4 });
    expect(handed).toStrictEqual(["tag-i131", undefined]);
    m.emit("call:participant_left", { call: null, userId: "i131" });
    expect(handed).toStrictEqual(["tag-i131", undefined]);
  });
});
