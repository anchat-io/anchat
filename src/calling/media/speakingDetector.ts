/**
 * Who is speaking, per peer connection.
 *
 * The rule a Space uses (`SFUClient.checkAudioLevels`): every 200 ms, the
 * inbound audio's `audioLevel` (0-1, linear) from the connection's stats, over
 * 0.01 is speaking, and only a change is told. A Space has ONE connection that
 * carries everyone, so it can only tell that someone speaks; a mesh call has
 * one connection per person, so the level of a connection IS that person's.
 *
 * Pure but for the timer: the stats are read through a function, and a change
 * is handed to a callback.
 */

import { logger } from "@/infrastructure/logger";

/** Over this level a person is speaking (a Space's `VAD_THRESHOLD`). */
export const SPEAKING_THRESHOLD = 0.01;
/** How often the levels are read (a Space's `VAD_INTERVAL_MS`). */
export const SPEAKING_INTERVAL_MS = 200;

/** The part of an `RTCStatsReport` read here. */
export interface StatsLike {
  forEach(fn: (report: { type?: string; kind?: string; audioLevel?: number }) => void): void;
}

/** The loudest inbound audio of one connection's stats, 0 when it has none. */
export function inboundAudioLevel(stats: StatsLike): number {
  let level = 0;
  stats.forEach(report => {
    if (report.type === "inbound-rtp" && report.kind === "audio") {
      level = Math.max(level, report.audioLevel ?? 0);
    }
  });
  return level;
}

export type SpeakingChange = (peerId: string, speaking: boolean, level: number) => void;

export class SpeakingDetector {
  private readonly speaking = new Map<string, boolean>();
  /** Peers whose stats failed, said once each: a read every 200 ms would flood the log. */
  private readonly failed = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly peers: () => string[],
    private readonly readStats: (peerId: string) => Promise<StatsLike | null>,
    private readonly onChange: SpeakingChange,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), SPEAKING_INTERVAL_MS);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.speaking.clear();
    this.failed.clear();
  }

  /** One read of every connection; a change is told, a steady state is not. */
  async tick(): Promise<void> {
    const peers = this.peers();
    for (const known of [...this.speaking.keys()]) {
      if (!peers.includes(known)) this.speaking.delete(known);
    }
    for (const peerId of peers) {
      let level: number;
      try {
        const stats = await this.readStats(peerId);
        if (!stats) continue;
        level = inboundAudioLevel(stats);
      } catch (error) {
        if (!this.failed.has(peerId)) {
          this.failed.add(peerId);
          logger.warn("call.speaking_stats_failed", { error: String(error) });
        }
        continue;
      }
      const now = level > SPEAKING_THRESHOLD;
      if (now !== (this.speaking.get(peerId) ?? false)) {
        this.speaking.set(peerId, now);
        this.onChange(peerId, now, level);
      }
    }
  }
}
