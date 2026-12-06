/**
 * A call's audio flow, each way, from what WebRTC reports — and a number the
 * platform did not report stays absent, never 0: a level of 0 is silence.
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { logger } from "@/infrastructure/logger";
import { AudioFlowProbe, readAudioStats } from "@/calling/media/audioFlowProbe";

function report(entries: Array<Record<string, unknown>>) {
  return { forEach: (cb: (e: Record<string, unknown>) => void) => entries.forEach(cb) };
}

const at = (ms: number, sent: number, received: number, receivedLevel = 0.2) =>
  report([
    { type: "media-source", kind: "audio", audioLevel: 0.31 },
    { type: "outbound-rtp", kind: "audio", timestamp: ms, bytesSent: sent },
    {
      type: "inbound-rtp",
      kind: "audio",
      timestamp: ms,
      bytesReceived: received,
      packetsReceived: 500,
      packetsLost: 2,
      audioLevel: receivedLevel,
      totalSamplesReceived: ms * 48,
      concealedSamples: 0,
    },
    { type: "inbound-rtp", kind: "video", timestamp: ms, bytesReceived: 999_999 },
  ]);

beforeEach(() => (logger.info as jest.Mock).mockClear());

it("reads the audio side of the report, not the video", () => {
  expect(readAudioStats(at(1_000, 100, 200))).toMatchObject({
    micLevel: 0.31,
    sentBytes: 100,
    receivedBytes: 200,
    receivedLevel: 0.2,
  });
});

it("leaves what was not reported absent, not zero", () => {
  const s = readAudioStats(report([{ type: "outbound-rtp", kind: "audio", bytesSent: 5 }]));
  expect(s).toMatchObject({ micLevel: null, receivedBytes: null, receivedLevel: null });
  expect(readAudioStats(report([{ type: "outbound-rtp", kind: "video" }]))).toBeNull();
});

it("says which way the audio stopped", () => {
  const probe = new AudioFlowProbe(() => "c1");
  probe.sample(at(0, 0, 0));
  // Sending ~32 kbps; nothing arriving from the peer.
  probe.sample(at(10_000, 40_000, 0, 0));

  expect(logger.info).toHaveBeenCalledWith("call.audio_flow", {
    callId: "c1",
    micLevel: 0.31,
    sendStreams: 1,
    receiveStreams: 1,
    sentReset: false,
    receivedReset: false,
    sentKbps: 32,
    receivedKbps: 0,
    receivedLevel: 0,
    concealedPct: 0,
    packetsLost: 0,
  });
});

it("logs no more often than every ten seconds", () => {
  const probe = new AudioFlowProbe(() => "c1");
  probe.sample(at(0, 0, 0));
  probe.sample(at(4_000, 100, 100));
  expect(logger.info).not.toHaveBeenCalled();
});

it("counts every send stream, so a dead one beside a new one does not read as silence", () => {
  const probe = new AudioFlowProbe(() => "c1");
  const two = (ms: number, oldBytes: number, newBytes: number) =>
    report([
      { type: "outbound-rtp", kind: "audio", timestamp: ms, bytesSent: oldBytes },
      { type: "outbound-rtp", kind: "audio", timestamp: ms, bytesSent: newBytes },
    ]);
  probe.sample(two(0, 1_000, 0));
  probe.sample(two(10_000, 1_000, 40_000)); // the old one stopped, the new one flows

  expect(logger.info).toHaveBeenCalledWith(
    "call.audio_flow",
    expect.objectContaining({ sendStreams: 2, sentKbps: 32, sentReset: false }),
  );
});

it("says a stream was replaced, rather than giving no rate", () => {
  const probe = new AudioFlowProbe(() => "c1");
  probe.sample(at(0, 50_000, 50_000));
  probe.sample(at(10_000, 2_000, 60_000));

  expect(logger.info).toHaveBeenCalledWith(
    "call.audio_flow",
    expect.objectContaining({ sentReset: true, sentKbps: null, receivedKbps: 8 }),
  );
});
