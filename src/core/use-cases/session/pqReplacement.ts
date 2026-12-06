/**
 * When a suite-2 session is replaced for its braid (D5 rule R).
 *
 * Two facts end a session's post-quantum healing, and both are kept IN THE STORED STATE:
 * - a named failure (`braid.failed`: `pq-ek-mismatch`, `pq-ek-invalid`, `pq-c1-mismatch`,
 *   `pq-epoch-confirmation-failed`, `pq-chunk-malformed`), set by the open that met it and
 *   committed with that message;
 * - the stall (`isStalled`, rule R): 32 round trips in one epoch without completing it, the
 *   braid not failed.
 *
 * The answer is read FROM THE STORED STATE ON EVERY SEND, never from the event
 * that set it: the open that sets `failed` commits it and nothing else, so an app killed
 * between that commit and its next send loses nothing — the next send reads the state and
 * replaces. The replacement is the re-handshake path (the next send re-handshakes), at most once a day
 * per peer device, one cap for the stall and the named failures alike (a broken peer
 * must not drain its own one-time prekeys).
 *
 * THE CAP LIVES OUTSIDE THE SESSION. A replacement makes a new session; a cap kept in the
 * session would go with the old one, and the new one could be replaced again at once. It is
 * the peer device's row (`peer_device_suite_floor.pq_replaced_at`, migration 0291 and
 * `SuiteFloorRepository`), read and written through `PqReplacementCapPort`, in the caller's
 * transaction. The rule over that row is here, once (`capAllows`).
 *
 * WHAT DOES NOT COUNT: ANY REFUSAL. A refusal moves nothing and so changes no stored
 * state, and nothing counts refusals: a replacement is decided from the
 * stored braid alone (a named failure the open committed, or a stall). Whether the peer
 * wrote a refusal (`authenticated`) is said in the log (`attributable`) and
 * nowhere else; a refusal answered on the header key's word alone could be written by
 * whoever holds a stale header key, which must not buy back the re-handshake the
 * classical ratchet shut it out of — and a counter of refusals would be where it bought it.
 *
 * Pure apart from the logger (`notePqTransition`): no network, no clock (the caller passes
 * `nowMs`), no database but the port the caller hands in.
 */

import { isStalled, type BraidFailure } from "@/data/crypto/v2/pqBraid";
import type { RatchetSessionStateS2 } from "@/data/crypto/v2/ratchetSessionS2";
import { isSessionS2, type AnySessionState } from "@/data/crypto/v2/ratchetSessionWire";
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";

/** "At most once a day": a rolling 24 hours, so no calendar and no time zone decides it. */
export const PQ_REPLACEMENT_SPACING_MS = 24 * 60 * 60 * 1000;

/** The peer device a session runs with: the cap's key. */
export interface PeerDevice {
  userId: string;
  deviceId: string;
}

/**
 * What the replacement needs of the cap row (`peer_device_suite_floor`), implemented by
 * `SuiteFloorRepository`. Every method takes the caller's `tx` (inside a transaction the
 * only way to the database is `tx`).
 */
export interface PqReplacementCapPort {
  /**
   * `pq_replaced_at` of the peer device's row, in ms: when its last stall or failure
   * replacement was recorded. Null: never replaced (no row, or a row with none). The row
   * belongs to the peer DEVICE, so it outlives every session with it.
   */
  pqReplacedAt(peer: PeerDevice, tx: Tx): Promise<number | null>;
  /**
   * Record a replacement at `atMs`, in the replacement's own transaction (the one that
   * writes the handshake). Creates the row when there is none; never touches the floor.
   */
  recordPqReplacement(peer: PeerDevice, atMs: number, tx: Tx): Promise<void>;
}

/** Why the braid asks for a replacement. */
export type PqTrigger =
  | { kind: "failed"; failure: BraidFailure }
  | { kind: "stalled"; roundTrips: number };

export type PqReplacementVerdict =
  /** Replace on this send (the re-handshake path); record it with `recordPqReplacementOn`. */
  | { replace: true; trigger: PqTrigger }
  /** The braid asks, and the peer device was replaced less than a day ago. */
  | { replace: false; why: "capped"; trigger: PqTrigger; lastReplacedAt: number }
  /** Nothing asks: a suite-1 session (no braid), or a braid that has not failed or stalled. */
  | { replace: false; why: "suite-1" | "healthy" };

/** What, in the stored state, asks for a replacement; null when nothing does. */
export function pqTriggerOf(state: AnySessionState): PqTrigger | null {
  if (!isSessionS2(state)) return null;
  const braid = state.braid;
  // MUTATION: `failed` not read — a named failure is never replaced; the session goes on
  // without post-quantum healing for good.
  if (braid.failed !== null) return { kind: "failed", failure: braid.failed };
  // MUTATION: the stall not read — a peer that keeps answering and never completes an
  // epoch is never named (rule R).
  if (isStalled(braid)) return { kind: "stalled", roundTrips: braid.roundTripsInEpoch };
  return null;
}

/**
 * Does the cap row allow a replacement at `nowMs`? Never replaced, or the last one a full
 * day ago. A clock set back reads as "within the day" until the day has passed on it: the
 * cap errs on the side of fewer replacements.
 */
export function capAllows(pqReplacedAt: number | null, nowMs: number): boolean {
  if (pqReplacedAt === null) return true;
  const since = nowMs - pqReplacedAt;
  // MUTATION: `since >= 0` dropped — a clock set back a day buys a replacement at once.
  return since >= 0 && since >= PQ_REPLACEMENT_SPACING_MS;
}

/** The verdict from the stored state and the cap row: pure. */
export function pqReplacementOf(
  state: AnySessionState,
  pqReplacedAt: number | null,
  nowMs: number,
): PqReplacementVerdict {
  const trigger = pqTriggerOf(state);
  if (!trigger) return { replace: false, why: isSessionS2(state) ? "healthy" : "suite-1" };
  // MUTATION: the cap not asked — a broken peer is re-handshaken on every send and its
  // one-time prekeys are drained.
  if (pqReplacedAt !== null && !capAllows(pqReplacedAt, nowMs)) {
    return { replace: false, why: "capped", trigger, lastReplacedAt: pqReplacedAt };
  }
  return { replace: true, trigger };
}

/**
 * The send's question, through the port: read the stored session's trigger and, only when
 * there is one, the cap row. Call it on EVERY send with the session as stored.
 */
export async function pqReplacementFor(
  state: AnySessionState,
  peer: PeerDevice,
  cap: PqReplacementCapPort,
  nowMs: number,
  tx: Tx,
): Promise<PqReplacementVerdict> {
  if (!pqTriggerOf(state)) return pqReplacementOf(state, null, nowMs);
  return pqReplacementOf(state, await cap.pqReplacedAt(peer, tx), nowMs);
}

/** The fields of a braid's log line: never a key, a seed, a chunk or a secret. */
function braidFields(state: RatchetSessionStateS2, peer: PeerDevice) {
  return {
    peer_device_id: peer.deviceId,
    session_id: state.sessionId,
    role: state.role,
    epoch: state.braid.epoch,
    last_mixed: state.braid.lastMixed,
    round_trips: state.braid.roundTripsInEpoch,
  };
}

/**
 * Record a replacement the verdict allowed, in the replacement's own transaction, and say
 * it. Refuses a verdict that did not allow one: the cap is never written for nothing.
 */
export async function recordPqReplacementOn(
  verdict: PqReplacementVerdict,
  state: RatchetSessionStateS2,
  peer: PeerDevice,
  cap: PqReplacementCapPort,
  nowMs: number,
  tx: Tx,
): Promise<void> {
  if (!verdict.replace) {
    throw new Error(`pqReplacement: nothing to record for a verdict of ${verdict.why}`);
  }
  await cap.recordPqReplacement(peer, nowMs, tx);
  logger.info("session.pq_replaced", {
    ...braidFields(state, peer),
    trigger: verdict.trigger.kind,
    ...(verdict.trigger.kind === "failed" ? { failure: verdict.trigger.failure } : {}),
  });
}

/**
 * One log line per named failure and per stall, at the open that committed it: `before` is
 * the stored session the open read, `after` the one it commits. Said once, on the
 * transition, so a session that stays failed or stalled across many messages is said once.
 * A new session (no `before`) that is already failed or stalled is said too.
 */
export function notePqTransition(
  before: AnySessionState | null,
  after: AnySessionState,
  peer: PeerDevice,
): void {
  if (!isSessionS2(after)) return;
  const was = before && isSessionS2(before) ? before.braid : null;
  // MUTATION: said on every message rather than on the transition — the log repeats one
  // failure for every message of the session until it is replaced.
  if (after.braid.failed !== null && (was === null || was.failed === null)) {
    logger.warn("session.pq_failed", { ...braidFields(after, peer), failure: after.braid.failed });
    return;
  }
  if (isStalled(after.braid) && (was === null || !isStalled(was))) {
    logger.warn("session.pq_stalled", braidFields(after, peer));
  }
}
