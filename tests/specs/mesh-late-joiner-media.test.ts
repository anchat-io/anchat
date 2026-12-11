/**
 * A party that joins a mesh call after someone muted must see them muted. The state was sent
 * only when it changed, to the parties joined then: a late joiner showed a muted person unmuted.
 * A video sender is capped only once its negotiation gave it encodings: written before, the
 * platform refused it ("1 encodings for a sender that has 0").
 *
 * MUTATIONS (each fails the named case):
 *   - firstConnected not raised on a pair's first "connected"   → "a pair's first connect tells the party"
 *   - firstConnected raised on every reconnect                  → "a reconnect does not tell it again"
 *   - the policy written to a sender with no encodings          → "a sender with no encodings is owed the policy"
 */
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
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { WebRTCManager } from "@/calling/managers/WebRTCManager";
import { MeshPairs, type PairWebRTC } from "@/calling/mesh/meshPairs";

function pairsWith(told: string[]) {
  const webrtc = {
    createPeerConnection: async () => undefined,
    closePeerConnection: () => undefined,
    resetIceRestartAttempts: () => undefined,
    applyVideoSenderPolicy: async () => undefined,
  } as unknown as PairWebRTC;
  return new MeshPairs(() => webrtc, {
    changed: () => undefined,
    lost: () => undefined,
    restartDue: () => undefined,
    firstConnected: userId => void told.push(userId),
  });
}

describe("a party newly connected to the mesh", () => {
  it("a pair's first connect tells the party", async () => {
    const told: string[] = [];
    const pairs = pairsWith(told);
    await pairs.open("c", "offerer", 1);
    pairs.onConnectionState("c", "connected");
    expect(told).toEqual(["c"]);
    pairs.closeAll();
  });

  it("a reconnect does not tell it again", async () => {
    const told: string[] = [];
    const pairs = pairsWith(told);
    await pairs.open("c", "offerer", 1);
    pairs.onConnectionState("c", "connected");
    pairs.onConnectionState("c", "disconnected");
    pairs.onConnectionState("c", "connected");
    expect(told).toEqual(["c"]);
    pairs.closeAll();
  });
});

describe("the video policy before a sender's negotiation", () => {
  it("a sender with no encodings is owed the policy", async () => {
    jest.spyOn(console, "log").mockImplementation(() => {});
    const webrtc = new WebRTCManager({ iceServers: [] } as never, "c1");
    const setParameters = jest.fn(async () => undefined);
    const peer: Record<string, unknown> = {
      peerId: "p",
      connection: {
        getSenders: () => [
          { track: { kind: "video" }, getParameters: () => ({ encodings: [] }), setParameters },
        ],
      },
    };
    (webrtc as unknown as { peers: Map<string, unknown> }).peers.set("p", peer);
    await webrtc.applyVideoSenderPolicy("p");
    expect(setParameters).not.toHaveBeenCalled();
    expect(peer.videoPolicyOwed).toBe(true);
  });
});
