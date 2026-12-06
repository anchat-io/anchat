/**
 * The 1:1 video has ONE controller, libwebrtc's own. The app sets a policy once per sender — the relay budget, 30 fps, no
 * scale, "balanced" — and a fixed 960x540@30 capture, and never moves either
 * from a stats sample. The size ladder that did trapped itself:
 * stepping down cut what was sent, which capped libwebrtc's estimate, which kept
 * the ladder down.
 *
 * Runs the REAL WebRTCManager with a fake peer connection.
 *
 * MUTATIONS (each fails the named case, on a Jest-mapped copy):
 *   - updatePeerQuality calls applyVideoSenderPolicy                 → "never touches the sender from a stats sample"
 *   - withVideoSenderPolicy sets a scaleResolutionDownBy of 1        → "sets the relay budget, 30 fps, no scale and balanced"
 *   - the capture's frameRate back to { ideal: 24, max: 30 }         → "captures a fixed 960x540 at 30 fps"
 *   - createAnswer sets the answer without withStartBitrate          → "sets every local offer and answer with the start bitrate"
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

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { WebRTCManager } from "@/calling/managers/WebRTCManager";
import { VIDEO_MAX_BITRATE_BPS, VIDEO_START_BITRATE_KBPS } from "@/calling/managers/constants";
import {
  oneToOneCaptureConstraints,
  withVideoSenderPolicy,
} from "@/calling/media/videoSenderPolicy";
import { logger } from "@/infrastructure/logger";

type Params = {
  encodings?: Array<Record<string, number | null | undefined>>;
  degradationPreference?: string | null;
};

function withSender(
  setParameters: (p: unknown) => Promise<void>,
  params: Params = { encodings: [{ maxBitrate: 100_000, scaleResolutionDownBy: 2 }] },
  extra: Record<string, unknown> = {},
) {
  const webrtc = new WebRTCManager({ iceServers: [] } as never, "c1");
  const sender = {
    track: { kind: "video" },
    getParameters: () => params,
    setParameters,
  };
  const connection = {
    getSenders: () => [{ track: { kind: "audio" } }, sender],
    ...extra,
  };
  (webrtc as unknown as { peers: Map<string, unknown> }).peers.set("peer", {
    peerId: "peer",
    connection,
  });
  return { webrtc, params };
}

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
});

beforeEach(() => {
  (logger.error as jest.Mock).mockClear();
});

describe("the sender policy", () => {
  it("sets the relay budget, 30 fps, no scale and balanced", async () => {
    const sent: Params[] = [];
    const { webrtc } = withSender(async p => {
      sent.push(JSON.parse(JSON.stringify(p)));
    });

    await webrtc.applyVideoSenderPolicy("peer");

    expect(sent).toEqual([
      {
        encodings: [
          { maxBitrate: VIDEO_MAX_BITRATE_BPS, maxFramerate: 30, scaleResolutionDownBy: null },
        ],
        degradationPreference: "balanced",
      },
    ]);
  });

  it("is the same on both platforms: it reads nothing from the track", () => {
    const a = withVideoSenderPolicy({ encodings: [{ scaleResolutionDownBy: 3, maxFramerate: 8 }] });
    const b = withVideoSenderPolicy<Params>({});
    expect(a).toEqual(b);
    expect(b.encodings).toEqual([
      { maxBitrate: VIDEO_MAX_BITRATE_BPS, maxFramerate: 30, scaleResolutionDownBy: null },
    ]);
  });

  it("logs a refused setParameters as an error and emits it to the call", async () => {
    const refusal = new Error("setParameters: unknown degradationPreference BALANCED");
    const { webrtc } = withSender(async () => {
      throw refusal;
    });
    const emitted: Array<{ peerId: string; error: Error }> = [];
    (webrtc as unknown as { on: (e: string, cb: (x: never) => void) => void }).on("error", x =>
      emitted.push(x),
    );

    await webrtc.applyVideoSenderPolicy("peer");

    expect(emitted).toEqual([{ peerId: "peer", error: refusal }]);
    expect(logger.error).toHaveBeenCalledWith(
      "call.video_sender_policy_refused",
      expect.objectContaining({ operation: "RTCRtpSender.setParameters", peerId: "peer" }),
    );
  });

  it("never touches the sender from a stats sample", async () => {
    const setParameters = jest.fn(async () => {});
    const stats = (ms: number, available: number) => ({
      forEach: (cb: (e: Record<string, unknown>) => void) =>
        [
          {
            type: "outbound-rtp",
            kind: "video",
            timestamp: ms,
            bytesSent: ms * 10,
            qualityLimitationReason: "bandwidth",
          },
          { type: "transport", id: "t", selectedCandidatePairId: "cp" },
          {
            type: "candidate-pair",
            id: "cp",
            currentRoundTripTime: 0.3,
            availableOutgoingBitrate: available,
          },
        ].forEach(cb),
    });
    let ms = 0;
    const { webrtc } = withSender(setParameters, undefined, {
      getStats: async () => stats((ms += 2_000), ms < 20_000 ? 150_000 : 2_000_000),
    });
    const update = (webrtc as unknown as { updatePeerQuality: (p: string) => Promise<void> })
      .updatePeerQuality;
    for (let i = 0; i < 20; i++) await update.call(webrtc, "peer");
    expect(setParameters).not.toHaveBeenCalled();
    expect((webrtc as unknown as Record<string, unknown>).onSentVideoSample).toBeUndefined();
  });

  it("reads the effective degradation preference back for the stats line", () => {
    const read = (params: Params) =>
      (
        withSender(async () => {}, params).webrtc as unknown as {
          readDegradationPreference: (p: string) => unknown;
        }
      ).readDegradationPreference("peer");
    expect(read({ degradationPreference: "balanced" })).toEqual({
      kind: "read",
      value: "balanced",
    });
    expect(read({})).toEqual({ kind: "read", value: null });
    const voice = new WebRTCManager({ iceServers: [] } as never, "c1");
    (voice as unknown as { peers: Map<string, unknown> }).peers.set("peer", {
      peerId: "peer",
      connection: { getSenders: () => [{ track: { kind: "audio" } }] },
    });
    expect(
      (
        voice as unknown as { readDegradationPreference: (p: string) => unknown }
      ).readDegradationPreference("peer"),
    ).toEqual({ kind: "no_video_sender" });
  });
});

describe("the capture", () => {
  it("captures a fixed 960x540 at 30 fps", () => {
    expect(oneToOneCaptureConstraints()).toEqual({
      facingMode: "user",
      width: { ideal: 960 },
      height: { ideal: 540 },
      frameRate: { ideal: 30 },
    });
  });

  it("is the one set of constraints both 1:1 camera acquisitions use, and nothing changes it mid-call", () => {
    const src = (f: string) => readFileSync(join(__dirname, "..", "..", "src", f), "utf8");
    for (const f of [
      "calling/managers/CallManager.ts",
      "calling/managers/handlers/P2PCallHandler.ts",
    ]) {
      expect(src(f)).toContain("oneToOneCaptureConstraints()");
      expect(src(f)).not.toMatch(/VIDEO_CAPTURE_(WIDTH|HEIGHT)/);
    }
    const manager = src("calling/managers/WebRTCManager.ts");
    expect(manager).not.toMatch(/applyConstraints/);
    expect(manager).not.toMatch(/scaleResolutionDownBy\s*=/);
  });
});

describe("the start bitrate", () => {
  const SDP = [
    "v=0",
    "m=video 9 UDP/TLS/RTP/SAVPF 96 97",
    "a=rtpmap:96 VP8/90000",
    "a=rtpmap:97 rtx/90000",
    "a=fmtp:97 apt=96",
    "",
  ].join("\r\n");
  const START = `a=fmtp:96 x-google-start-bitrate=${VIDEO_START_BITRATE_KBPS}`;

  function withConnection() {
    const set: Array<{ type: string; sdp: string }> = [];
    const connection = {
      createOffer: async () => ({ type: "offer", sdp: SDP }),
      createAnswer: async () => ({ type: "answer", sdp: SDP }),
      setLocalDescription: async (d: { type: string; sdp: string }) => {
        set.push(d);
        connection.localDescription = d;
      },
      setRemoteDescription: async () => {},
      localDescription: null as null | { type: string; sdp: string },
      signalingState: "stable",
      iceGatheringState: "complete",
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const webrtc = new WebRTCManager({ iceServers: [] } as never, "c1");
    (webrtc as unknown as { peers: Map<string, unknown> }).peers.set("peer", {
      peerId: "peer",
      connection,
      polite: true,
      makingOffer: false,
      ignoreOffer: false,
      isSettingRemoteAnswerPending: false,
    });
    return { webrtc, set };
  }

  it("sets every local offer and answer with the start bitrate, and sends what it set", async () => {
    const { webrtc, set } = withConnection();
    const answer = await webrtc.createAnswer("peer");
    const offer = await webrtc.createOffer("peer");
    const again = await webrtc.renegotiate("peer");
    const reanswer = await webrtc.handleRemoteOffer("peer", { type: "offer", sdp: SDP });
    expect(set.map(d => d.type)).toEqual(["answer", "offer", "offer", "answer"]);
    for (const d of [...set, answer, offer, again!, reanswer!]) {
      expect(d.sdp).toContain(START);
      expect(d.sdp).not.toContain("a=fmtp:97 apt=96;x-google");
    }
  });
});
