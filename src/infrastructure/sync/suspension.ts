/**
 * A call cut off by the app being suspended, told apart from a server that did not answer.
 *
 * A call's deadline is a JS timer. While the OS holds the app suspended (iOS in the
 * background, Android once its background time ends) no JS runs and no timer fires, but
 * the wall clock goes on: at the return the timer fires at once, long after it was due,
 * and the call reads as a TIMEOUT of a minute or more on a server that may have answered
 * in milliseconds. A timer that fires on time while the app runs is the server's
 * timeout and stays a TIMEOUT; one that fires `SUSPENSION_GAP_MS` or more past its due
 * time was held back by the device, and the call is `INTERRUPTED`: transient, sent
 * again once the app runs, said at info, and never counted against the server.
 */

import { GlogTransportError } from "@/infrastructure/grouplog/transport";
import { RpcError } from "./types";

/** The code of a call whose deadline passed while the app was suspended. */
export const INTERRUPTED = "INTERRUPTED" as const;

/**
 * How late past its due time a deadline must fire to have been held back by a suspension.
 * Far above any delay a busy JS thread puts on a timer, far below the minute a
 * suspension of a backgrounded app lasts.
 */
export const SUSPENSION_GAP_MS = 10_000;

/**
 * Whether a deadline of `budgetMs` counted from `startedAt`, found passed at `now`, fired
 * so late that the app was suspended in between.
 */
export function deadlineHeldBySuspension(
  startedAt: number,
  budgetMs: number,
  now: number = Date.now(),
): boolean {
  return now - startedAt - Math.max(0, budgetMs) >= SUSPENSION_GAP_MS;
}

/**
 * Whether `err` is a call cut off by a suspension: an RPC error (`RpcError`,
 * `AuthRpcError`) with the code `INTERRUPTED`, the group log's transport failure
 * made from one, a door socket's `interrupted` failure, or a bounded fetch's
 * deadline marked interrupted.
 */
export function isInterruption(err: unknown): boolean {
  if (err instanceof GlogTransportError) return err.interrupted;
  if (!(err instanceof Error)) return false;
  // `AuthRpcError`, `DoorSocketError` and `RequestDeadlineError` by their names: their
  // modules import this one, so their classes cannot be.
  switch (err.name) {
    case "DoorSocketError":
      return (err as { failure?: unknown }).failure === "interrupted";
    case "RequestDeadlineError":
      return (err as { interrupted?: unknown }).interrupted === true;
  }
  const typed = err instanceof RpcError || err.name === "AuthRpcError";
  return typed && (err as { code?: unknown }).code === INTERRUPTED;
}
