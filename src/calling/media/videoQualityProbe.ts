/**
 * What a call's video actually is, measured.
 *
 * The 1:1 send cap, the degradation preference, the codec and the SFU's start profile
 * were all set for reasons written next to them, and none against a number. So
 * before any of them moves, this logs what WebRTC reports during real calls:
 * the resolution and frame rate sent and received, the bitrate, and — the
 * question that decides what to change — WHY the sender is holding back
 * (`qualityLimitationReason`: `bandwidth`, `cpu`, `other` or `none`).
 *
 * A FIELD THE PLATFORM DOES NOT REPORT IS `null`, NEVER 0 OR "none". A missing
 * limitation reason read as "none" would say the sender was unconstrained when
 * the instrument simply was not there — the exact mistake that cost three
 * rounds of diagnosis once already (the rule: "A measurement that can be
 * absent must never report zero").
 */

import { logger } from "@/infrastructure/logger";

/** One reading of the numbers this probe cares about, as the stats report has them. */
interface VideoStatsSnapshot {
  timestampMs: number | null;
  sent: {
    width: number | null;
    height: number | null;
    fps: number | null;
    bytes: number | null;
    limitationReason: string | null;
    /** Seconds spent under each limitation since the stream started. */
    limitationSeconds: Record<string, number> | null;
    codec: string | null;
    encoder: string | null;
    /** What the sender's rate control is aiming at, bits per second. */
    targetBitrate: number | null;
    /** Sum of the quantiser of every encoded frame; only a count with `framesEncoded`. */
    qpSum: number | null;
    framesEncoded: number | null;
    nackCount: number | null;
    retransmittedBytesSent: number | null;
    /** Seconds the encoder spent encoding, all frames so far. */
    totalEncodeTime: number | null;
    packetsSent: number | null;
  } | null;
  /** The remote's report on what this device sent (`remote-inbound-rtp`, video). */
  remote: {
    packetsLost: number | null;
    fractionLost: number | null;
    jitterMs: number | null;
  } | null;
  received: {
    width: number | null;
    height: number | null;
    fps: number | null;
    bytes: number | null;
    packetsLost: number | null;
    packetsReceived: number | null;
    jitterMs: number | null;
    freezeCount: number | null;
    codec: string | null;
    decoder: string | null;
  } | null;
  rttMs: number | null;
  availableOutgoingKbps: number | null;
  packetsDiscardedOnSend: number | null;
  /**
   * Why the candidate pair's numbers (`rttMs`, `availableOutgoingKbps`,
   * `packetsDiscardedOnSend`) are all null, or null when the pair was found.
   */
  pairAbsent: PairAbsence | null;
}

/**
 * The pair is the transport's own `selectedCandidatePairId`, never a guess by
 * state or nomination (a guess picked a pair with no
 * `availableOutgoingBitrate` about every 10 s). When it cannot be named, the
 * reason is said and nothing stands in for it.
 */
export type PairAbsence =
  | "no_selected_candidate_pair_id"
  | "several_selected_candidate_pairs"
  | "selected_pair_not_in_report";

type StatsEntry = Record<string, unknown> & { type?: unknown; id?: unknown };

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

/** Read the video numbers out of an `RTCStatsReport` (or anything with `forEach`). */
export function readVideoStats(report: {
  forEach: (cb: (entry: StatsEntry) => void) => void;
}): VideoStatsSnapshot {
  const entries: StatsEntry[] = [];
  report.forEach(e => entries.push(e));
  const codecs = new Map<string, string>();
  for (const e of entries) {
    if (e.type === "codec" && typeof e.id === "string") {
      const mime = str(e.mimeType);
      if (mime) codecs.set(e.id, mime);
    }
  }
  const codecOf = (e: StatsEntry) =>
    typeof e.codecId === "string" ? (codecs.get(e.codecId) ?? null) : null;

  // With several encodings (simulcast) the widest is the one worth reporting.
  const widest = (kind: string) =>
    entries
      .filter(e => e.type === kind && e.kind === "video")
      .sort((a, b) => (num(b.frameWidth) ?? 0) - (num(a.frameWidth) ?? 0))[0];

  const out = widest("outbound-rtp");
  const inb = widest("inbound-rtp");
  const remoteInb = entries.find(e => e.type === "remote-inbound-rtp" && e.kind === "video");
  const { pair, absent: pairAbsent } = selectedPair(entries);

  const durations = out?.qualityLimitationDurations;
  const limitationSeconds =
    durations && typeof durations === "object"
      ? Object.fromEntries(
          Object.entries(durations as Record<string, unknown>).flatMap(([k, v]) => {
            const n = num(v);
            return n === null ? [] : [[k, n]];
          }),
        )
      : null;

  const jitter = num(inb?.jitter);
  const rtt = num(pair?.currentRoundTripTime);
  const available = num(pair?.availableOutgoingBitrate);

  return {
    timestampMs: num(out?.timestamp) ?? num(inb?.timestamp),
    sent: out
      ? {
          width: num(out.frameWidth),
          height: num(out.frameHeight),
          fps: num(out.framesPerSecond),
          bytes: num(out.bytesSent),
          limitationReason: str(out.qualityLimitationReason),
          limitationSeconds,
          codec: codecOf(out),
          encoder: str(out.encoderImplementation),
          targetBitrate: num(out.targetBitrate),
          qpSum: num(out.qpSum),
          framesEncoded: num(out.framesEncoded),
          nackCount: num(out.nackCount),
          retransmittedBytesSent: num(out.retransmittedBytesSent),
          totalEncodeTime: num(out.totalEncodeTime),
          packetsSent: num(out.packetsSent),
        }
      : null,
    remote: remoteInb
      ? {
          packetsLost: num(remoteInb.packetsLost),
          fractionLost: num(remoteInb.fractionLost),
          jitterMs:
            num(remoteInb.jitter) === null ? null : Math.round(num(remoteInb.jitter)! * 1000),
        }
      : null,
    received: inb
      ? {
          width: num(inb.frameWidth),
          height: num(inb.frameHeight),
          fps: num(inb.framesPerSecond),
          bytes: num(inb.bytesReceived),
          packetsLost: num(inb.packetsLost),
          packetsReceived: num(inb.packetsReceived),
          jitterMs: jitter === null ? null : Math.round(jitter * 1000),
          freezeCount: num(inb.freezeCount),
          codec: codecOf(inb),
          decoder: str(inb.decoderImplementation),
        }
      : null,
    rttMs: rtt === null ? null : Math.round(rtt * 1000),
    availableOutgoingKbps: available === null ? null : Math.round(available / 1000),
    packetsDiscardedOnSend: num(pair?.packetsDiscardedOnSend),
    pairAbsent,
  };
}

/** The candidate pair the transport says it uses (`transport.selectedCandidatePairId`). */
export function selectedPair(entries: readonly StatsEntry[]): {
  pair: StatsEntry | null;
  absent: PairAbsence | null;
} {
  const ids = new Set(
    entries
      .filter(e => e.type === "transport")
      .map(e => str(e.selectedCandidatePairId))
      .filter((id): id is string => id !== null),
  );
  if (ids.size === 0) return { pair: null, absent: "no_selected_candidate_pair_id" };
  if (ids.size > 1) return { pair: null, absent: "several_selected_candidate_pairs" };
  const [id] = ids;
  const pair = entries.find(e => e.type === "candidate-pair" && e.id === id);
  return pair ? { pair, absent: null } : { pair: null, absent: "selected_pair_not_in_report" };
}

/**
 * Share of the packets sent between two readings that the remote reports lost
 * (0..1), or null when either end lacks a counter, time did not move, or the
 * remote's count went DOWN (duplicates make it negative: that is not a
 * measurement of zero loss).
 */
export function lossFractionBetween(
  then: VideoStatsSnapshot | null | undefined,
  now: VideoStatsSnapshot,
): number | null {
  const lostThen = then?.remote?.packetsLost ?? null;
  const lostNow = now.remote?.packetsLost ?? null;
  const sentThen = then?.sent?.packetsSent ?? null;
  const sentNow = now.sent?.packetsSent ?? null;
  if (lostThen === null || lostNow === null || sentThen === null || sentNow === null) return null;
  const lost = lostNow - lostThen;
  const sent = sentNow - sentThen;
  if (lost < 0 || sent <= 0) return null;
  return Math.min(1, lost / sent);
}

/** kbps between two byte counters, or null when either end is missing. */
export function kbpsBetween(
  bytesThen: number | null,
  bytesNow: number | null,
  msThen: number | null,
  msNow: number | null,
): number | null {
  if (bytesThen === null || bytesNow === null || msThen === null || msNow === null) return null;
  const ms = msNow - msThen;
  if (ms <= 0 || bytesNow < bytesThen) return null;
  return Math.round(((bytesNow - bytesThen) * 8) / ms);
}

/**
 * Mean quantiser of the frames encoded between two readings, or null when
 * either reading lacks the counters or no frame was encoded in between. A high
 * value at a given resolution means the encoder is starved of bits (it is what
 * triggers WebRTC's quality scaler); the lifetime mean would hide a recent change.
 */
export function avgQpBetween(
  then: { qpSum: number | null; framesEncoded: number | null } | null | undefined,
  now: { qpSum: number | null; framesEncoded: number | null },
): number | null {
  if (!then || then.qpSum === null || then.framesEncoded === null) return null;
  if (now.qpSum === null || now.framesEncoded === null) return null;
  const frames = now.framesEncoded - then.framesEncoded;
  if (frames <= 0) return null;
  return Math.round(((now.qpSum - then.qpSum) / frames) * 10) / 10;
}

/**
 * The degradation preference the sender reports, read back from
 * `RTCRtpSender.getParameters()`. `no_video_sender`: nothing sends a
 * camera to read from; `value: null`: the platform reported none. `call.video_stats`
 * says which, and never writes a preference that was not reported.
 */
export type DegradationPreferenceReading =
  { kind: "read"; value: string | null } | { kind: "no_video_sender" };

/**
 * The least time between two `call.video_stats` debug lines. The 1:1
 * monitor reads every 2 s (`WebRTCManager.QUALITY_MONITOR_INTERVAL`), so each
 * of its readings is a line; this only holds back a faster feeder.
 */
const STATS_EVERY_MS = 1_000;

/** How often a sample is logged; the monitors that feed this run faster. */
const LOG_EVERY_MS = 10_000;

/**
 * Logs one call's video quality: a line every ~10 s while it runs, and one
 * summary when it ends. Fed the stats report the call's own monitor already
 * reads, so it adds no `getStats` of its own.
 */
export class VideoQualityProbe {
  private first: VideoStatsSnapshot | null = null;
  private lastLogged: VideoStatsSnapshot | null = null;
  private latest: VideoStatsSnapshot | null = null;
  private previous: VideoStatsSnapshot | null = null;
  private samples = 0;
  private finished = false;
  private lastStatsAt: number | null = null;

  constructor(
    /** "p2p" (1:1, TURN-relayed) or "sfu" (group). */
    private readonly path: "p2p" | "sfu",
    private readonly callId: () => string | null,
    /**
     * Reads the sender's degradation preference back for `call.video_stats`.
     * Not given (the SFU path): the line says it was not read.
     */
    private readonly readDegradationPreference?: () => DegradationPreferenceReading,
  ) {}

  sample(report: Parameters<typeof readVideoStats>[0]): void {
    if (this.finished) return;
    const now = readVideoStats(report);
    if (!now.sent && !now.received) return; // a voice call: nothing to say
    this.latest = now;
    this.first ??= now;
    const previous = this.previous;
    this.previous = now;
    const sentKbps = kbpsBetween(
      previous?.sent?.bytes ?? null,
      now.sent?.bytes ?? null,
      previous?.timestampMs ?? null,
      now.timestampMs,
    );
    const sentBps = sentKbps === null ? null : sentKbps * 1000;
    this.logStats(now, previous, sentBps);
    const since = this.lastLogged;
    if (
      since &&
      now.timestampMs !== null &&
      since.timestampMs !== null &&
      now.timestampMs - since.timestampMs < LOG_EVERY_MS
    ) {
      return;
    }
    this.samples += 1;
    logger.info("call.video_quality", {
      callId: this.callId(),
      path: this.path,
      sent: now.sent && {
        res: res(now.sent.width, now.sent.height),
        fps: now.sent.fps,
        kbps: since
          ? kbpsBetween(
              since.sent?.bytes ?? null,
              now.sent.bytes,
              since.timestampMs,
              now.timestampMs,
            )
          : null,
        limitedBy: now.sent.limitationReason,
        codec: now.sent.codec,
        encoder: now.sent.encoder,
        // Why the rate is what it is: the target the encoder was given, the
        // quantiser it needed to hit it, and whether the network cost it frames.
        targetKbps:
          now.sent.targetBitrate === null ? null : Math.round(now.sent.targetBitrate / 1000),
        avgQp: avgQpBetween(since?.sent, now.sent),
        framesEncoded: now.sent.framesEncoded,
        nackCount: now.sent.nackCount,
        retransmittedBytesSent: now.sent.retransmittedBytesSent,
        totalEncodeTimeS: now.sent.totalEncodeTime,
      },
      received: now.received && {
        res: res(now.received.width, now.received.height),
        fps: now.received.fps,
        kbps: since
          ? kbpsBetween(
              since.received?.bytes ?? null,
              now.received.bytes,
              since.timestampMs,
              now.timestampMs,
            )
          : null,
        lossPct: lossPct(now.received.packetsLost, now.received.packetsReceived),
        jitterMs: now.received.jitterMs,
        freezes: now.received.freezeCount,
        codec: now.received.codec,
      },
      rttMs: now.rttMs,
      availableOutgoingKbps: now.availableOutgoingKbps,
      pairAbsent: now.pairAbsent,
    });
    this.lastLogged = now;
  }

  /**
   * One debug line per reading no closer than STATS_EVERY_MS to the last: the
   * raw numbers a device test reads. Measurement only: nothing acts
   * on it. Nothing is derived but the deltas; a field the platform did not
   * report is null, and a whole reading that is absent says why
   * (`pairAbsent`, `degradationPreferenceAbsent`).
   */
  private logStats(
    now: VideoStatsSnapshot,
    previous: VideoStatsSnapshot | null,
    sentBps: number | null,
  ): void {
    if (
      this.lastStatsAt !== null &&
      now.timestampMs !== null &&
      now.timestampMs - this.lastStatsAt < STATS_EVERY_MS
    ) {
      return;
    }
    this.lastStatsAt = now.timestampMs;
    const degradation: DegradationPreferenceReading | null =
      this.readDegradationPreference?.() ?? null;
    logger.debug("call.video_stats", {
      callId: this.callId(),
      path: this.path,
      ts: now.timestampMs,
      degradationPreference: degradation?.kind === "read" ? degradation.value : null,
      degradationPreferenceAbsent:
        degradation === null
          ? "not_read"
          : degradation.kind === "no_video_sender"
            ? "no_video_sender"
            : degradation.value === null
              ? "not_reported"
              : null,
      outbound: now.sent && {
        bytesSent: now.sent.bytes,
        sentKbps: sentBps === null ? null : Math.round(sentBps / 1000),
        fps: now.sent.fps,
        res: res(now.sent.width, now.sent.height),
        qpSum: now.sent.qpSum,
        framesEncoded: now.sent.framesEncoded,
        avgQp: avgQpBetween(previous?.sent, now.sent),
        targetBitrate: now.sent.targetBitrate,
        limitedBy: now.sent.limitationReason,
        limitedSeconds: now.sent.limitationSeconds,
        encoder: now.sent.encoder,
        codec: now.sent.codec,
      },
      pair:
        now.pairAbsent === null
          ? {
              availableOutgoingBitrate:
                now.availableOutgoingKbps === null ? null : now.availableOutgoingKbps * 1000,
              rttMs: now.rttMs,
              packetsDiscardedOnSend: now.packetsDiscardedOnSend,
            }
          : null,
      pairAbsent: now.pairAbsent,
      remote: now.remote && {
        packetsLost: now.remote.packetsLost,
        fractionLost: now.remote.fractionLost,
        jitterMs: now.remote.jitterMs,
        lossFraction: lossFractionBetween(previous, now),
      },
    });
  }

  /** The call ended: one line that says what the whole call was like. */
  finish(): void {
    if (this.finished) return;
    this.finished = true;
    const first = this.first;
    const last = this.latest;
    if (!first || !last) return;
    logger.info("call.video_quality_summary", {
      callId: this.callId(),
      path: this.path,
      samples: this.samples,
      seconds:
        first.timestampMs !== null && last.timestampMs !== null
          ? Math.round((last.timestampMs - first.timestampMs) / 1000)
          : null,
      sentAvgKbps: kbpsBetween(
        first.sent?.bytes ?? null,
        last.sent?.bytes ?? null,
        first.timestampMs,
        last.timestampMs,
      ),
      receivedAvgKbps: kbpsBetween(
        first.received?.bytes ?? null,
        last.received?.bytes ?? null,
        first.timestampMs,
        last.timestampMs,
      ),
      // Seconds the sender spent held back, by reason — the number that says
      // whether the cap, the network or the phone is the limit.
      limitedSeconds: last.sent?.limitationSeconds ?? null,
      lastSentRes: last.sent ? res(last.sent.width, last.sent.height) : null,
      lastReceivedRes: last.received ? res(last.received.width, last.received.height) : null,
      lossPct: last.received
        ? lossPct(last.received.packetsLost, last.received.packetsReceived)
        : null,
      freezes: last.received?.freezeCount ?? null,
    });
  }
}

function res(w: number | null, h: number | null): string | null {
  return w === null || h === null ? null : `${w}x${h}`;
}

function lossPct(lost: number | null, received: number | null): number | null {
  if (lost === null || received === null || lost + received === 0) return null;
  return Math.round((lost / (lost + received)) * 1000) / 10;
}
