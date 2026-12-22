/**
 * What this phone asked of its address at a start: every door request (by op and class) and
 * every group-log public call (by function), with how many were refused by a rate limit and how
 * many had no answer. Said as one `plane.summary` line at moments the composition root picks
 * (a minute and three minutes after the account went live).
 *
 * Measurement only, in memory: names and counts, never a door, a peer or a group. Nothing here
 * changes what is sent or when.
 */
import { logger } from "@/infrastructure/logger";
import { RpcError } from "@/infrastructure/sync/types";
import { DoorSocketError } from "./DoorSocketPool";
import type { DoorClass } from "./interfaces";

export interface PlaneCountSink {
  door(op: string, cls: DoorClass): void;
  glog(fn: string): void;
  /** A request counted above failed: a rate limit's refusal or no answer is counted by name. */
  failed(err: unknown): void;
}

export class PlaneCount implements PlaneCountSink {
  private readonly doors = new Map<string, Record<DoorClass, number>>();
  private readonly glogs = new Map<string, number>();
  private refused = 0;
  private timedOut = 0;
  private startedAt: number;

  constructor(private readonly now: () => number = () => Date.now()) {
    this.startedAt = now();
  }

  /** Count from now: what came before (the stack's build) is dropped. */
  begin(): void {
    this.doors.clear();
    this.glogs.clear();
    this.refused = 0;
    this.timedOut = 0;
    this.startedAt = this.now();
  }

  door(op: string, cls: DoorClass): void {
    const row = this.doors.get(op) ?? { interactive: 0, arrival: 0, background: 0 };
    row[cls] += 1;
    this.doors.set(op, row);
  }

  glog(fn: string): void {
    this.glogs.set(fn, (this.glogs.get(fn) ?? 0) + 1);
  }

  failed(err: unknown): void {
    const code = (err as { code?: unknown } | null)?.code;
    if ((err instanceof RpcError || typeof code === "string") && code === "RATE_LIMITED") {
      this.refused += 1;
    } else if (
      (err instanceof DoorSocketError && err.failure === "timeout") ||
      (err instanceof RpcError && err.code === "TIMEOUT")
    ) {
      this.timedOut += 1;
    }
  }

  /** One `plane.summary` line: everything counted since this count began. */
  say(): void {
    logger.info("plane.summary", {
      window_s: Math.round((this.now() - this.startedAt) / 1000),
      door: Object.fromEntries(this.doors),
      glog: Object.fromEntries(this.glogs),
      refused: this.refused,
      timed_out: this.timedOut,
    });
  }
}
