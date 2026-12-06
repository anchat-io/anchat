/**
 * Whether a call's audio actually flows, each way, measured.
 *
 * A call can be "connected" — ICE up, the relay chosen, the RTT fine — and
 * still be silent one way. Seen on a phone: after a network drop and an
 * ICE restart the call reconnected, video flowed, and there was no sound, and
 * nothing in either log could say which direction was silent or where it
 * stopped. This logs, every ~10 s of a 1:1 call:
 *
 *  - the microphone's level (`media-source`): is this phone capturing sound?
 *  - audio sent (`outbound-rtp`): is it leaving?
 *  - audio received and its level (`inbound-rtp`): is the other side's arriving,
 *    and is there sound in it?
 *
 * The four together place a silence: a mic at 0, packets that stop, packets
 * that arrive empty, or packets that arrive with sound this phone does not play.
 *
 * A FIELD THE PLATFORM DOES NOT REPORT IS `null`, NEVER 0 (the rule: "A
 * measurement that can be absent must never report zero"): a level of 0 means
 * silence, and a level that was never reported must not read as one.
 */

import { logger } from "@/infrastructure/logger";
import { kbpsBetween } from "./videoQualityProbe";

interface AudioStatsSnapshot {
  timestampMs: number | null;
  /** 0..1, the microphone's current level (the loudest audio source). */
  micLevel: number | null;
  /** Audio send / receive streams in the report. A renegotiation can leave a
   *  dead one beside a new one, so the counters below cover all of them. */
  sendStreams: number;
  receiveStreams: number;
  sentBytes: number | null;
  receivedBytes: number | null;
  packetsLost: number | null;
  /** 0..1, the loudest audio arriving from the peer. */
  receivedLevel: number | null;
  totalSamplesReceived: number | null;
  concealedSamples: number | null;
}

type StatsEntry = Record<string, unknown> & { type?: unknown };

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Sum of a field over entries, or null when none of them reports it. */
function sum(entries: StatsEntry[], field: string): number | null {
  const values = entries.map(e => num(e[field])).filter((v): v is number => v !== null);
  return values.length === 0 ? null : values.reduce((a, b) => a + b, 0);
}

function max(entries: StatsEntry[], field: string): number | null {
  const values = entries.map(e => num(e[field])).filter((v): v is number => v !== null);
  return values.length === 0 ? null : Math.max(...values);
}

/** Read the audio numbers out of an `RTCStatsReport` (or anything with `forEach`). */
export function readAudioStats(report: {
  forEach: (cb: (entry: StatsEntry) => void) => void;
}): AudioStatsSnapshot | null {
  const entries: StatsEntry[] = [];
  report.forEach(e => entries.push(e));
  // Older stacks name the kind `mediaType`.
  const audio = (type: string) =>
    entries.filter(e => e.type === type && (e.kind ?? e.mediaType) === "audio");
  const sources = audio("media-source");
  const out = audio("outbound-rtp");
  const inb = audio("inbound-rtp");
  if (sources.length === 0 && out.length === 0 && inb.length === 0) return null;
  return {
    timestampMs: max(out, "timestamp") ?? max(inb, "timestamp") ?? max(sources, "timestamp"),
    micLevel: max(sources, "audioLevel"),
    sendStreams: out.length,
    receiveStreams: inb.length,
    sentBytes: sum(out, "bytesSent"),
    receivedBytes: sum(inb, "bytesReceived"),
    packetsLost: sum(inb, "packetsLost"),
    receivedLevel: max(inb, "audioLevel"),
    totalSamplesReceived: sum(inb, "totalSamplesReceived"),
    concealedSamples: sum(inb, "concealedSamples"),
  };
}

/** Share of the samples in a window the decoder had to invent, in percent. */
function concealedPct(then: AudioStatsSnapshot, now: AudioStatsSnapshot): number | null {
  if (
    then.totalSamplesReceived === null ||
    now.totalSamplesReceived === null ||
    then.concealedSamples === null ||
    now.concealedSamples === null
  ) {
    return null;
  }
  const total = now.totalSamplesReceived - then.totalSamplesReceived;
  if (total <= 0) return null;
  return Math.round(((now.concealedSamples - then.concealedSamples) / total) * 1000) / 10;
}

function level(v: number | null): number | null {
  return v === null ? null : Math.round(v * 1000) / 1000;
}

/** A counter that went backwards: its stream was replaced, not silent. */
function wentBack(then: number | null, now: number | null): boolean {
  return then !== null && now !== null && now < then;
}

const LOG_EVERY_MS = 10_000;

/**
 * Logs one call's audio flow every ~10 s. Fed the stats report the call's own
 * monitor already reads, so it adds no `getStats` of its own.
 */
export class AudioFlowProbe {
  private lastLogged: AudioStatsSnapshot | null = null;

  constructor(private readonly callId: () => string | null) {}

  sample(report: Parameters<typeof readAudioStats>[0]): void {
    const now = readAudioStats(report);
    if (!now) return;
    const since = this.lastLogged;
    if (!since) {
      this.lastLogged = now;
      return;
    }
    if (
      now.timestampMs === null ||
      since.timestampMs === null ||
      now.timestampMs - since.timestampMs < LOG_EVERY_MS
    ) {
      return;
    }
    logger.info("call.audio_flow", {
      callId: this.callId(),
      micLevel: level(now.micLevel),
      sendStreams: now.sendStreams,
      receiveStreams: now.receiveStreams,
      // "Reset" and "no number" are two facts: a counter that went backwards
      // is a replaced stream, and says so instead of a null rate.
      sentReset: wentBack(since.sentBytes, now.sentBytes),
      receivedReset: wentBack(since.receivedBytes, now.receivedBytes),
      sentKbps: kbpsBetween(since.sentBytes, now.sentBytes, since.timestampMs, now.timestampMs),
      receivedKbps: kbpsBetween(
        since.receivedBytes,
        now.receivedBytes,
        since.timestampMs,
        now.timestampMs,
      ),
      receivedLevel: level(now.receivedLevel),
      concealedPct: concealedPct(since, now),
      packetsLost:
        now.packetsLost === null || since.packetsLost === null
          ? null
          : now.packetsLost - since.packetsLost,
    });
    this.lastLogged = now;
  }
}
