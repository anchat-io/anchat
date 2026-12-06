/**
 * The video quality diagnostic reads what WebRTC reports, and a
 * number the platform did not report stays absent — never 0, never "none".
 *
 * The candidate pair is the transport's `selectedCandidatePairId`: a
 * pair picked by state/nomination had no `availableOutgoingBitrate` about every
 * 10 s. No id, no pair: null, with the reason on the line.
 *
 * MUTATIONS (each fails the named case, on a Jest-mapped copy):
 *   - selectedPair falls back to a succeeded/nominated pair → "never guesses a pair"
 *   - the degradation reading logged as "balanced" when not reported → "says a degradation preference the platform did not report is absent"
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { logger } from "@/infrastructure/logger";
import {
  avgQpBetween,
  kbpsBetween,
  readVideoStats,
  selectedPair,
  VideoQualityProbe,
} from "@/calling/media/videoQualityProbe";

function report(entries: Array<Record<string, unknown>>) {
  return { forEach: (cb: (e: Record<string, unknown>) => void) => entries.forEach(cb) };
}

const encoderStats = (frames: number, qpSum: number) => ({
  targetBitrate: 1_200_000,
  framesEncoded: frames,
  qpSum,
  nackCount: 7,
  retransmittedBytesSent: 4_000,
  totalEncodeTime: 3.5,
});

const at = (
  ms: number,
  sentBytes: number,
  receivedBytes: number,
  encoder: Record<string, number> = {},
) =>
  report([
    { type: "codec", id: "c1", mimeType: "video/VP8" },
    {
      type: "outbound-rtp",
      kind: "video",
      timestamp: ms,
      frameWidth: 1280,
      frameHeight: 720,
      framesPerSecond: 30,
      bytesSent: sentBytes,
      qualityLimitationReason: "bandwidth",
      qualityLimitationDurations: { none: 4, bandwidth: 6, cpu: 0, other: 0 },
      codecId: "c1",
      ...encoder,
    },
    {
      type: "inbound-rtp",
      kind: "video",
      timestamp: ms,
      frameWidth: 640,
      frameHeight: 480,
      framesPerSecond: 24,
      bytesReceived: receivedBytes,
      packetsLost: 5,
      packetsReceived: 995,
      jitter: 0.012,
      codecId: "c1",
    },
    { type: "transport", id: "t1", selectedCandidatePairId: "cp1" },
    {
      type: "candidate-pair",
      id: "cp1",
      state: "succeeded",
      nominated: true,
      currentRoundTripTime: 0.092,
      availableOutgoingBitrate: 1_500_000,
    },
  ]);

describe("reading a call's video stats", () => {
  it("reads resolution, frame rate, the limitation and the codec on both sides", () => {
    const s = readVideoStats(at(1_000, 0, 0));
    expect(s.sent).toMatchObject({
      width: 1280,
      height: 720,
      fps: 30,
      limitationReason: "bandwidth",
      limitationSeconds: { none: 4, bandwidth: 6, cpu: 0, other: 0 },
      codec: "video/VP8",
    });
    expect(s.received).toMatchObject({ width: 640, height: 480, fps: 24, jitterMs: 12 });
    expect(s.rttMs).toBe(92);
    expect(s.availableOutgoingKbps).toBe(1500);
  });

  it("reports what the platform did not report as absent, not as zero or none", () => {
    const s = readVideoStats(
      report([{ type: "outbound-rtp", kind: "video", timestamp: 1, bytesSent: 10 }]),
    );
    expect(s.sent).toMatchObject({
      width: null,
      fps: null,
      limitationReason: null,
      limitationSeconds: null,
      codec: null,
      targetBitrate: null,
      qpSum: null,
      framesEncoded: null,
      nackCount: null,
      retransmittedBytesSent: null,
      totalEncodeTime: null,
    });
    expect(s.received).toBeNull();
    expect(s.rttMs).toBeNull();
  });

  it("reads what the encoder was aiming at and what it cost", () => {
    const s = readVideoStats(at(1_000, 0, 0, encoderStats(240, 7200)));
    expect(s.sent).toMatchObject({
      targetBitrate: 1_200_000,
      framesEncoded: 240,
      qpSum: 7200,
      nackCount: 7,
      retransmittedBytesSent: 4_000,
      totalEncodeTime: 3.5,
    });
  });

  it("averages the quantiser over the interval, and says nothing it cannot know", () => {
    const sent = (frames: number | null, qpSum: number | null) => ({
      framesEncoded: frames,
      qpSum,
    });
    expect(avgQpBetween(sent(100, 3000), sent(220, 7200))).toBe(35);
    expect(avgQpBetween(null, sent(220, 7200))).toBeNull();
    expect(avgQpBetween(sent(null, 3000), sent(220, 7200))).toBeNull();
    expect(avgQpBetween(sent(100, 3000), sent(220, null))).toBeNull();
    expect(avgQpBetween(sent(100, 3000), sent(100, 3000))).toBeNull();
  });

  it("computes kbps from two readings, and nothing from one", () => {
    expect(kbpsBetween(0, 1_250_000, 0, 10_000)).toBe(1000);
    expect(kbpsBetween(null, 1_250_000, 0, 10_000)).toBeNull();
    expect(kbpsBetween(10, 5, 0, 10_000)).toBeNull();
  });

  it("logs about every ten seconds and one summary at the end", () => {
    const info = logger.info as jest.Mock;
    info.mockClear();
    const probe = new VideoQualityProbe("p2p", () => "call-1");
    probe.sample(at(0, 0, 0) as never);
    probe.sample(at(2_000, 250_000, 125_000) as never);
    probe.sample(at(10_000, 1_250_000, 625_000) as never);
    probe.finish();
    probe.finish();

    const lines = info.mock.calls.map(c => c[0]);
    expect(lines).toEqual([
      "call.video_quality",
      "call.video_quality",
      "call.video_quality_summary",
    ]);
    expect(info.mock.calls[1][1]).toMatchObject({
      callId: "call-1",
      sent: { res: "1280x720", kbps: 1000, limitedBy: "bandwidth", codec: "video/VP8" },
      received: { res: "640x480", kbps: 500, lossPct: 0.5 },
    });
    expect(info.mock.calls[2][1]).toMatchObject({
      seconds: 10,
      sentAvgKbps: 1000,
      limitedSeconds: { bandwidth: 6 },
    });
  });

  it("logs the target, the interval's quantiser and the retransmissions", () => {
    const info = logger.info as jest.Mock;
    info.mockClear();
    const probe = new VideoQualityProbe("p2p", () => "call-1");
    probe.sample(at(0, 0, 0, encoderStats(100, 3000)) as never);
    probe.sample(at(10_000, 1_250_000, 0, encoderStats(220, 7200)) as never);

    expect(info.mock.calls[1][1].sent).toMatchObject({
      targetKbps: 1200,
      avgQp: 35,
      framesEncoded: 220,
      nackCount: 7,
      retransmittedBytesSent: 4_000,
      totalEncodeTimeS: 3.5,
    });
  });

  it("logs absent encoder numbers as null, never 0", () => {
    const info = logger.info as jest.Mock;
    info.mockClear();
    const probe = new VideoQualityProbe("p2p", () => "call-1");
    probe.sample(at(0, 0, 0) as never);
    expect(info.mock.calls[0][1].sent).toMatchObject({
      targetKbps: null,
      avgQp: null,
      framesEncoded: null,
      nackCount: null,
      retransmittedBytesSent: null,
      totalEncodeTimeS: null,
    });
  });

  it("says nothing for a voice call", () => {
    const info = logger.info as jest.Mock;
    info.mockClear();
    const probe = new VideoQualityProbe("sfu", () => "room");
    probe.sample(report([{ type: "inbound-rtp", kind: "audio", timestamp: 1 }]) as never);
    probe.finish();
    expect(info).not.toHaveBeenCalled();
  });
});

describe("the candidate pair is the one the transport selected", () => {
  const pairs = [
    // What the old guess took: succeeded and nominated, but not the one in use.
    {
      type: "candidate-pair",
      id: "stale",
      state: "succeeded",
      nominated: true,
      currentRoundTripTime: 0.4,
    },
    {
      type: "candidate-pair",
      id: "used",
      state: "succeeded",
      nominated: false,
      currentRoundTripTime: 0.3,
      availableOutgoingBitrate: 1_400_000,
    },
  ];

  it("takes the pair named by the transport", () => {
    const s = readVideoStats(
      report([
        { type: "outbound-rtp", kind: "video", timestamp: 1 },
        { type: "transport", id: "t", selectedCandidatePairId: "used" },
        ...pairs,
      ]),
    );
    expect(s.pairAbsent).toBeNull();
    expect(s.rttMs).toBe(300);
    expect(s.availableOutgoingKbps).toBe(1400);
  });

  it("never guesses a pair: no selectedCandidatePairId is no pair, said by name", () => {
    expect(selectedPair([{ type: "transport", id: "t" }, ...pairs])).toEqual({
      pair: null,
      absent: "no_selected_candidate_pair_id",
    });
    const s = readVideoStats(
      report([{ type: "outbound-rtp", kind: "video", timestamp: 1 }, ...pairs]),
    );
    expect(s.pairAbsent).toBe("no_selected_candidate_pair_id");
    expect(s.rttMs).toBeNull();
    expect(s.availableOutgoingKbps).toBeNull();
  });

  it("names an id the report has no pair for, and two transports that disagree", () => {
    expect(
      selectedPair([{ type: "transport", id: "t", selectedCandidatePairId: "gone" }, ...pairs]),
    ).toEqual({ pair: null, absent: "selected_pair_not_in_report" });
    expect(
      selectedPair([
        { type: "transport", id: "t1", selectedCandidatePairId: "used" },
        { type: "transport", id: "t2", selectedCandidatePairId: "stale" },
        ...pairs,
      ]),
    ).toEqual({ pair: null, absent: "several_selected_candidate_pairs" });
  });
});

describe("the raw stats line, measurement only", () => {
  const withRemote = (
    ms: number,
    bytes: number,
    packetsSent: number,
    lost: number | null,
    transport = true,
  ) =>
    report([
      {
        type: "outbound-rtp",
        kind: "video",
        timestamp: ms,
        bytesSent: bytes,
        packetsSent,
        qualityLimitationReason: "none",
      },
      {
        type: "remote-inbound-rtp",
        kind: "video",
        ...(lost === null ? {} : { packetsLost: lost }),
        fractionLost: 0.01,
        jitter: 0.004,
      },
      ...(transport ? [{ type: "transport", id: "t", selectedCandidatePairId: "cp" }] : []),
      { type: "candidate-pair", id: "cp", state: "succeeded", currentRoundTripTime: 0.05 },
    ]);
  const lines = () =>
    (logger.debug as jest.Mock).mock.calls.filter(c => c[0] === "call.video_stats");

  beforeEach(() => (logger.debug as jest.Mock).mockClear());

  it("logs every 2 s reading of the 1:1 monitor, no closer than a second, with the loss between them", () => {
    const probe = new VideoQualityProbe(
      "p2p",
      () => "c",
      () => ({ kind: "read", value: "balanced" }),
    );
    probe.sample(withRemote(1_000, 0, 0, 0));
    probe.sample(withRemote(3_000, 50_000, 200, 6));
    probe.sample(withRemote(3_500, 60_000, 210, 6)); // too close to the last line
    probe.sample(withRemote(5_000, 100_000, 400, 4)); // count went DOWN: unknown, not 0
    expect(lines()).toHaveLength(3);
    expect(lines()[1][1]).toMatchObject({
      degradationPreference: "balanced",
      degradationPreferenceAbsent: null,
      outbound: { bytesSent: 50_000, sentKbps: 200, limitedBy: "none", targetBitrate: null },
      pair: { availableOutgoingBitrate: null, rttMs: 50, packetsDiscardedOnSend: null },
      pairAbsent: null,
      remote: { packetsLost: 6, fractionLost: 0.01, jitterMs: 4, lossFraction: 0.03 },
    });
    expect(lines()[2][1].remote.lossFraction).toBeNull();
    expect(lines()[1][1]).not.toHaveProperty("step");
  });

  it("logs the pair as null with the reason when the transport names none", () => {
    const probe = new VideoQualityProbe(
      "p2p",
      () => "c",
      () => ({ kind: "read", value: "balanced" }),
    );
    probe.sample(withRemote(1_000, 0, 0, 0, false));
    expect(lines()[0][1]).toMatchObject({
      pair: null,
      pairAbsent: "no_selected_candidate_pair_id",
    });
  });

  it("says a degradation preference the platform did not report is absent", () => {
    const cases: Array<[unknown, string | null]> = [
      [{ kind: "read", value: null }, "not_reported"],
      [{ kind: "no_video_sender" }, "no_video_sender"],
      [undefined, "not_read"],
    ];
    for (const [reading, absent] of cases) {
      (logger.debug as jest.Mock).mockClear();
      const probe = new VideoQualityProbe(
        "p2p",
        () => "c",
        reading === undefined ? undefined : () => reading as never,
      );
      probe.sample(withRemote(1_000, 0, 0, 0));
      expect(lines()[0][1]).toMatchObject({
        degradationPreference: null,
        degradationPreferenceAbsent: absent,
      });
    }
  });
});
