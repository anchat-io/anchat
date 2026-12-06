/**
 * The JavaScript's marks of a wake's way to its notification (a background
 * message notification after a cold start took ~11 s on the Seeker, and a release build keeps no
 * JavaScript log to say where). The native `WakeTimeline` (anchat-ntfy) holds the timeline and
 * writes it as one `wake.timeline` line when the wake ends; each step here calls `wakeMark` once
 * it is done, and the native side keeps it only while a wake's timeline is open and the step was
 * not marked yet. A step reached with no wake in flight (the app in front, a reconnect) is nothing.
 *
 * A MEASUREMENT, never a fact: nothing waits on a mark and nothing is decided from one. On iOS it
 * is a no-op (anchat-ntfy is Android-only; the notification extension is the iPhone's wake path).
 * A mark that fails is said and goes no further — the one reason a failure is not carried on is
 * that a broken instrument must never stop the wake, the pull or the post it measures.
 */

import { markNtfyWake, type NtfyWakeMark } from "anchat-ntfy";
import { logger } from "@/infrastructure/logger";

export type WakeMark = NtfyWakeMark;

export function wakeMark(name: WakeMark): void {
  try {
    markNtfyWake(name);
  } catch (err) {
    // Diagnostics only: said, and ignored (see above).
    logger.warn("wake.mark_failed", {
      name,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
