/**
 * What this device does about its own signed prekey, decided from facts.
 * Pure: the use case reads the facts,
 * asks this, and acts on the answer.
 *
 * THE STATE MACHINE OF A PAIR (SPK + PQSPK)
 *
 *   pending ──server accepts──▶ current ──successor accepted──▶ retired ──proof──▶ purged
 *      │                                                           │
 *      └──publish refused for good / never left──▶ discarded       └─ opens bootstraps for the
 *                                                                     grace from its successor's
 *                                                                     acceptance, then `prekey-retired`
 *
 *   - The DEVICE decides to draw (first run, the period passed on the server's
 *     clock, the bundle the server serves for it is not its own, or its own
 *     advertises another set of session suites than this build accepts), to
 *     promote a pending pair the server turns out to hold, and to discard a
 *     pending pair whose publish is dead.
 *   - The SERVER decides acceptance, by number: above the device's high-water
 *     mark or not at all (`prekeys-publish`).
 *   - The DEVICE decides refusal of a retired pair (past the grace) and the
 *     purge (after the proof) — see `DevicePrekeySecretRepository` and
 *     `SignedPrekeyKeeper`.
 *
 * WHAT EACH FAILURE LOOKS LIKE HERE
 *   - ack lost: the pair is still pending; the served bundle names it, and it is
 *     promoted from the server's own moment.
 *   - publish refused as stale (a restored backup, a second install): the pair
 *     is not served; its publish row is dead, so it is discarded and a new pair
 *     is drawn ABOVE the number the server holds.
 *   - the server regressed, or serves a pair this device does not hold: drawn
 *     above both, at most once an hour when not due on the clock.
 *   - this build accepts other session suites than its served pair advertises (an
 *     update, the move to suite 2, a v4 pair served with no set at all): drawn at
 *     once, through the same hourly bound, so peers select against what this
 *     build accepts now.
 *   - the server cannot be asked: only what is true locally is acted on (a
 *     first pair, a due rotation, a dead publish) — never a guess about the
 *     server.
 */

import type { SignedPrekeyPolicy } from "./signedPrekeyPolicy";

/** The bundle the server serves for THIS device, as three facts and not one. */
export type ServedOwnBundle =
  | {
      kind: "served";
      spkId: string;
      spkSeq: number;
      acceptedAt: string;
      /**
       * The session suites the served pair advertises, as the server
       * stores it: 0 for a pair stored before it had the column (a v4 pair).
       */
      sessionSuites: number;
    }
  /** The server holds no signed prekey for this device (or no credential yet). */
  | { kind: "none" }
  /** It could not be asked (network, an account not finished): nothing is assumed. */
  | { kind: "unknown"; detail: string };

export interface PlannedMark {
  spkId: string;
  spkSeq: number;
  /** Server clock, ISO; null while pending. */
  acceptedAt: string | null;
}

export interface SignedPrekeyPlanInput {
  marks: readonly PlannedMark[];
  /**
   * The newest pending pair's publish is still going to be tried (queued,
   * in flight, or parked for the next boot). False: refused for good, or gone.
   */
  pendingPublishLive: boolean;
  served: ServedOwnBundle;
  /** Server time (`ServerClock.nowMs`). */
  nowMs: number;
  policy: SignedPrekeyPolicy;
  /** Asked because a handshake named a signed prekey this device does not hold. */
  forced: boolean;
  /** When this process last drew a pair that was not due on the clock. */
  lastOffClockDrawMs: number | null;
  /** The session suites this build accepts (`ACCEPTED_SESSION_SUITE_BITS`). */
  acceptedSessionSuites: number;
}

export type DrawWhy =
  | "first"
  | "due"
  | "behind-server"
  | "forced"
  | "dead-publish"
  /** The served pair advertises another set of session suites than this build accepts. */
  | "suites-changed";

export type SignedPrekeyPlan =
  | { kind: "keep" }
  | { kind: "promote"; spkId: string; acceptedAt: string }
  | {
      kind: "wait";
      why: "publish-pending" | "too-soon";
    }
  | {
      kind: "draw";
      why: DrawWhy;
      /** The number the new pair carries: above every number this device or the server holds. */
      seq: number;
      /** A pending pair to drop first: it is not going to be accepted. */
      discard: string | null;
    };

function newest<T extends { spkSeq: number }>(rows: readonly T[]): T | undefined {
  return rows.reduce<T | undefined>((a, b) => (a && a.spkSeq >= b.spkSeq ? a : b), undefined);
}

function acceptedMs(mark: PlannedMark): number {
  const ms = Date.parse(mark.acceptedAt as string);
  if (!Number.isFinite(ms)) {
    throw new Error(`signedPrekeyPlan: accepted_at "${String(mark.acceptedAt)}" is not a time`);
  }
  return ms;
}

export function planSignedPrekey(input: SignedPrekeyPlanInput): SignedPrekeyPlan {
  const { marks, served, policy } = input;
  const pending = newest(marks.filter(m => m.acceptedAt === null));
  const current = newest(marks.filter(m => m.acceptedAt !== null));
  const servedSeq = served.kind === "served" ? served.spkSeq : 0;
  const above = (excluded?: string) =>
    Math.max(servedSeq, ...marks.filter(m => m.spkId !== excluded).map(m => m.spkSeq), 0) + 1;

  // Nothing numbered held: the first pair, above whatever the server has.
  if (marks.length === 0) return { kind: "draw", why: "first", seq: above(), discard: null };

  // The server holds our pending pair: it accepted it, at its own moment.
  if (pending && served.kind === "served" && served.spkId === pending.spkId) {
    return { kind: "promote", spkId: pending.spkId, acceptedAt: served.acceptedAt };
  }

  // A pending pair whose publish will never be tried again: dropped, redrawn.
  if (pending && !input.pendingPublishLive) {
    return offClock(input, "dead-publish", above(pending.spkId), pending.spkId);
  }

  // What the server serves is neither of our two live pairs.
  const ours = new Set([pending?.spkId, current?.spkId]);
  const foreign = served.kind === "none" || (served.kind === "served" && !ours.has(served.spkId));
  if (foreign) {
    // Our pending pair is numbered above the server's and on its way: wait for it.
    if (pending && (served.kind === "none" || pending.spkSeq > servedSeq)) {
      return { kind: "wait", why: "publish-pending" };
    }
    return offClock(input, input.forced ? "forced" : "behind-server", above(), null);
  }

  // The served pair is ours and current, and advertises a set this build no
  // longer accepts (or none, a v4 pair): drawn at once, not at the next period —
  // a peer selects its suite from the advertisement. A pending pair drawn by this
  // build carries the set already: it is waited for.
  if (
    !pending &&
    served.kind === "served" &&
    served.sessionSuites !== input.acceptedSessionSuites
  ) {
    return offClock(input, "suites-changed", above(), null);
  }

  // Due on the clock: the current pair has served its period, nothing pending.
  if (!pending && current && input.nowMs - acceptedMs(current) >= policy.rotationPeriodMs) {
    return { kind: "draw", why: "due", seq: above(), discard: null };
  }
  return { kind: "keep" };
}

/** A draw that is NOT due on the clock: at most once per `forcedIntervalMs` in a process. */
function offClock(
  input: SignedPrekeyPlanInput,
  why: Exclude<DrawWhy, "first" | "due">,
  seq: number,
  discard: string | null,
): SignedPrekeyPlan {
  const { lastOffClockDrawMs, nowMs, policy } = input;
  if (lastOffClockDrawMs !== null && nowMs - lastOffClockDrawMs < policy.forcedIntervalMs) {
    return { kind: "wait", why: "too-soon" };
  }
  return { kind: "draw", why, seq, discard };
}
