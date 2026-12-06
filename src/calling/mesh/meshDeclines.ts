/**
 * Group rings declined on the phone's own call surface (CallKit, the notification's
 * Decline) before this device could send the decline (on anonymous
 * seats).
 *
 * A group ring's decline is `group-call.decline {call_id, seat_id, secret}` on a
 * call cap: the SECRET is in the ring's sealed deposit (`group.seat`), which the
 * push does not carry. A decline tapped on the push therefore waits here, by its
 * call and seat (the push's `ringId`), until the ring opens (`MeshCalls.onRing`,
 * after the pull the decline asks for) and is sent then, never rung. It is not an
 * outbox row: the outbox sends on the account's own socket, which a seat op must
 * never use. A decline lost with the process (the ring never opened in time) is
 * the server's MISSED at its 30 s ring window: the backstop, stated.
 *
 * Module-level: it must outlive the call manager it waits for (a cold start).
 */

import { logger } from "@/infrastructure/logger";

/** A pending decline waits no longer than a ring can still be rung (`STALE_INVITE_MS`). */
export const MESH_DECLINE_HOLD_MS = 60_000;

export type MeshDeclineSettled = "sent" | "refused";

interface Pending {
  callId: string;
  seatId: string;
  account: string | null;
  at: number;
}

const pending = new Map<string, Pending>();
const listeners = new Set<(decline: Pending) => void>();
const waiters = new Map<string, Set<(outcome: MeshDeclineSettled) => void>>();
/**
 * Declines settled, kept as long as a pending one (`MESH_DECLINE_HOLD_MS`): the decline can
 * reach the server BEFORE the native surface starts waiting for it (the ring opened at the pull
 * the decline asked for while the call was still being ended here). A wait that begins after
 * the settle reads it, instead of holding iOS background time for its whole budget and saying
 * "not delivered" of a decline that was. MUTATION: not kept — "a decline settled before its
 * wait began is read as settled" fails.
 */
const settled = new Map<string, { outcome: MeshDeclineSettled; at: number }>();

const keyOf = (callId: string, seatId: string) => `${callId}@${seatId}`;

/** The user declined the ring `seatId` of `callId` on the native surface, under `account` (null: unnamed). */
export function noteMeshDecline(
  callId: string,
  seatId: string,
  account: string | null,
  now: number = Date.now(),
): void {
  const decline = { callId, seatId, account, at: now };
  pending.set(keyOf(callId, seatId), decline);
  logger.info("call.mesh.decline_noted", {});
  for (const listener of listeners) listener(decline);
}

/**
 * Whether a decline of this ring is pending (and take it): the ring that opens is
 * declined, never rung. A decline noted under another account is not this one's.
 */
export function takeMeshDecline(
  callId: string,
  seatId: string,
  account: string,
  now: number = Date.now(),
): boolean {
  const key = keyOf(callId, seatId);
  const decline = pending.get(key);
  if (!decline) return false;
  pending.delete(key);
  if (now - decline.at > MESH_DECLINE_HOLD_MS) return false;
  return decline.account === null || decline.account === account;
}

/** Hear every decline noted from now on (the running call manager acts on a ring it holds). */
export function onMeshDecline(listener: (decline: Pending) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The decline of `seatId` of `callId` reached the server (or was refused for good). */
export function settleMeshDecline(
  callId: string,
  seatId: string,
  outcome: MeshDeclineSettled,
  now: number = Date.now(),
): void {
  const key = keyOf(callId, seatId);
  for (const [k, s] of settled) if (now - s.at > MESH_DECLINE_HOLD_MS) settled.delete(k);
  settled.set(key, { outcome, at: now });
  const waiting = waiters.get(key);
  waiters.delete(key);
  for (const done of waiting ?? []) done(outcome);
}

/** Wait, at most `budgetMs`, for the decline of `seatId` of `callId` to settle. */
export function waitMeshDecline(
  callId: string,
  seatId: string,
  budgetMs: number,
): Promise<MeshDeclineSettled | "unsent"> {
  const key = keyOf(callId, seatId);
  const already = settled.get(key);
  if (already && Date.now() - already.at <= MESH_DECLINE_HOLD_MS) {
    return Promise.resolve(already.outcome);
  }
  return new Promise(resolve => {
    const set = waiters.get(key) ?? new Set();
    waiters.set(key, set);
    const done = (outcome: MeshDeclineSettled) => {
      clearTimeout(timer);
      resolve(outcome);
    };
    const timer = setTimeout(() => {
      set.delete(done);
      if (set.size === 0) waiters.delete(key);
      resolve("unsent");
    }, budgetMs);
    set.add(done);
  });
}

/** Forget every pending decline (the account's manager is gone for good). */
export function clearMeshDeclines(): void {
  pending.clear();
  settled.clear();
}
