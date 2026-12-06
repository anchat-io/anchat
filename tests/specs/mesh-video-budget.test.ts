/**
 * A mesh call's camera budget per peer connection. Every connection has its own encoder and congestion controller, none
 * aware of the others: the cap per connection keeps their sum near a 1:1
 * call's 900 kbps. The budget is a value set on every sender at every change of
 * the number of connections — never from a stats sample — and a 1:1
 * call nobody adds to keeps exactly the policy it had.
 *
 * Runs the REAL WebRTCManager over fake senders and a fake camera track.
 *
 * MUTATIONS (each fails the named case, on a Jest-mapped copy):
 *   - CAP_KBPS[2] = 900                                  → "caps each connection by how many there are"
 *   - START_KBPS[3] = 600                                 → "starts libwebrtc's estimate under the cap"
 *   - applySendBudget writing only the first peer         → "writes the new cap to every sender, not only a new one"
 *   - the active flag written on the 1:1 budget too       → "leaves the 1:1 sender policy exactly as it was"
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
import { meshVideoBudget, MESH_VIDEO_TIER } from "@/calling/media/meshVideoBudget";
import {
  ONE_TO_ONE_VIDEO_BUDGET,
  meshSendBudget,
  withVideoSenderPolicy,
} from "@/calling/media/videoSenderPolicy";
import { VIDEO_MAX_BITRATE_BPS, VIDEO_START_BITRATE_KBPS } from "@/calling/managers/constants";

type Params = { encodings?: Array<Record<string, unknown>>; degradationPreference?: string | null };

function managerWithPeers(peerIds: string[]) {
  const webrtc = new WebRTCManager({ iceServers: [] } as never, "g1");
  const sent = new Map<string, Params[]>();
  const peers = (webrtc as unknown as { peers: Map<string, unknown> }).peers;
  for (const id of peerIds) {
    sent.set(id, []);
    const sender = {
      track: { kind: "video" },
      getParameters: (): Params => ({ encodings: [{}] }),
      setParameters: async (p: Params) => {
        sent.get(id)!.push(JSON.parse(JSON.stringify(p)));
      },
    };
    peers.set(id, { peerId: id, connection: { getSenders: () => [sender] } });
  }
  const resized: object[] = [];
  const track = {
    getSettings: () => ({ deviceId: "front", facingMode: "user", width: 960, height: 540 }),
    applyConstraints: async (c: object) => {
      resized.push(c);
    },
  };
  (webrtc as unknown as { localStream: unknown }).localStream = {
    getVideoTracks: () => [track],
  };
  return { webrtc, sent, resized };
}

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
});

describe("the mesh budget table", () => {
  it("caps each connection by how many there are", () => {
    expect([1, 2, 3].map(n => meshVideoBudget(n, "standard").maxBitrateBps)).toEqual([
      900_000, 500_000, 350_000,
    ]);
  });

  it("starts libwebrtc's estimate under the cap", () => {
    expect([1, 2, 3].map(n => meshVideoBudget(n, "standard").startBitrateKbps)).toEqual([
      600, 450, 300,
    ]);
  });

  it("captures 640x360 at 24 for the whole mesh call, also back down to one connection", () => {
    for (const n of [1, 2, 3]) {
      expect(meshVideoBudget(n, "standard").capture).toEqual({
        width: 640,
        height: 360,
        frameRate: 24,
      });
      expect(meshVideoBudget(n, "standard").maxFramerate).toBe(24);
    }
  });

  it("refuses a connection count a mesh cannot hold", () => {
    expect(() => meshVideoBudget(0, "standard")).toThrow(/1-3 peer connections/);
    expect(() => meshVideoBudget(4, "standard")).toThrow(/1-3 peer connections/);
  });

  it("has the fallback rows decided now: 320x180@15 at 200 kbps, then no video, at three connections only", () => {
    expect(meshVideoBudget(3, "reduced")).toMatchObject({
      maxBitrateBps: 200_000,
      capture: { width: 320, height: 180, frameRate: 15 },
      startBitrateKbps: 200,
      active: true,
    });
    expect(meshVideoBudget(2, "reduced").maxBitrateBps).toBe(500_000);
    expect(meshVideoBudget(3, "audio_only").active).toBe(false);
    expect(meshVideoBudget(2, "audio_only").active).toBe(true);
  });

  it("runs the standard row until a test on phones says otherwise", () => {
    expect(MESH_VIDEO_TIER).toBe("standard");
    expect(meshSendBudget(2)).toEqual(meshVideoBudget(2, "standard"));
  });
});

describe("the budget on the senders", () => {
  it("writes the new cap to every sender, not only a new one", async () => {
    const { webrtc, sent } = managerWithPeers(["b", "c"]);
    await webrtc.applySendBudget(meshSendBudget(2));
    for (const id of ["b", "c"]) {
      expect(sent.get(id)!.at(-1)!.encodings![0]).toMatchObject({
        maxBitrate: 500_000,
        maxFramerate: 24,
        active: true,
      });
    }
  });

  it("raises every remaining sender's cap when a party leaves", async () => {
    const { webrtc, sent } = managerWithPeers(["b", "c"]);
    await webrtc.applySendBudget(meshSendBudget(2));
    (webrtc as unknown as { peers: Map<string, unknown> }).peers.delete("c");
    await webrtc.applySendBudget(meshSendBudget(1));
    expect(sent.get("b")!.at(-1)!.encodings![0].maxBitrate).toBe(900_000);
  });

  it("resizes the live camera once, keeping which camera it is, when the capture changes", async () => {
    const { webrtc, resized } = managerWithPeers(["b"]);
    await webrtc.applySendBudget(meshSendBudget(1));
    await webrtc.applySendBudget(meshSendBudget(2));
    expect(resized).toEqual([
      { deviceId: "front", facingMode: "user", width: 640, height: 360, frameRate: 24 },
    ]);
  });

  it("asks a camera turned on in a mesh call for the mesh capture", async () => {
    const { webrtc } = managerWithPeers([]);
    await webrtc.applySendBudget(meshSendBudget(3));
    expect(webrtc.captureConstraints()).toEqual({
      facingMode: "user",
      width: { ideal: 640 },
      height: { ideal: 360 },
      frameRate: { ideal: 24 },
    });
  });

  it("writes the start bitrate of the budget into the next offer", async () => {
    const { webrtc } = managerWithPeers([]);
    await webrtc.applySendBudget(meshSendBudget(3));
    const sdp = ["v=0", "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=rtpmap:96 VP8/90000", ""].join("\r\n");
    const set: string[] = [];
    (webrtc as unknown as { peers: Map<string, unknown> }).peers.set("b", {
      peerId: "b",
      connection: {
        createOffer: async () => ({ type: "offer", sdp }),
        setLocalDescription: async (d: { sdp: string }) => set.push(d.sdp),
        localDescription: null,
        iceGatheringState: "complete",
      },
    });
    await webrtc.createOffer("b");
    expect(set[0]).toContain("x-google-start-bitrate=300");
  });
});

describe("a 1:1 call nobody adds to", () => {
  it("leaves the 1:1 sender policy exactly as it was", () => {
    expect(withVideoSenderPolicy<Params>({})).toEqual({
      encodings: [
        { maxBitrate: VIDEO_MAX_BITRATE_BPS, maxFramerate: 30, scaleResolutionDownBy: null },
      ],
      degradationPreference: "balanced",
    });
    expect(ONE_TO_ONE_VIDEO_BUDGET.startBitrateKbps).toBe(VIDEO_START_BITRATE_KBPS);
    expect(new WebRTCManager({ iceServers: [] } as never).sendBudget()).toBe(
      ONE_TO_ONE_VIDEO_BUDGET,
    );
  });
});
