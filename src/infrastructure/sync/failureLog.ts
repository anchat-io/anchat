/**
 * How a background step's failure is said.
 *
 * Two facts, two levels. A network failure a later attempt is expected to get
 * past — an `RpcError` whose code `isTransientRpcCode` names: a socket that
 * closed (`NOT_CONNECTED`, the answer lost with it included), a timeout, a
 * gateway that could not take the call — is a WARN with its code. Everything
 * else (a `LocalDbStalledError`, a refusal, a bug) stays an ERROR. A call this
 * device never sent (offline, stopped, an open circuit) is an INFO: a state, as
 * is a device or stack that is not acting (a session not bound, waiting for an
 * approval, removed from its account, stopping). So is a call the app's suspension cut
 * off (`INTERRUPTED`, `suspension.ts`): the device's time ran out, not the server's.
 * Every failed pull used to be an ERROR, so a normal reconnect drew a red box
 * in a dev build and the log could not tell it from a lane that stalled.
 */

import { logger } from "@/infrastructure/logger";
import { AccountEndedError } from "@/infrastructure/account/accountEnded";
import { deviceStopOfError } from "@/infrastructure/crypto/deviceRemoved";
import { isStopError } from "@/infrastructure/infraLifetime";
import { DoorSocketError } from "@/infrastructure/delivery/DoorSocketPool";
import {
  CircuitOpenError,
  RequestNeverSentError,
  RpcError,
  isAdmissionWait,
  isSessionBindingRefusal,
  isTransientRpcCode,
  type NeverSentWhy,
  type RpcErrorCode,
} from "./types";
import { INTERRUPTED, isInterruption } from "./suspension";

/** The step not sent: info, one event for every step, `step` names which. */
export const STEP_NOT_SENT_EVENT = "step.not_sent";
/** The step ended by this device's or this stack's standing: info, `why` names which. */
export const STEP_NOT_ACTING_EVENT = "step.not_acting";
/** The step's call cut off by the app being suspended: info, `step` names which. */
export const STEP_INTERRUPTED_EVENT = "step.interrupted";

/**
 * Why this device or this stack is not acting, when that is why `err` happened
 * (a state, not a failure), or null for any other error:
 *   - a refusal that ends when the standing changes: the session not bound to
 *     the device, waiting for approval, denied, lapsed, revoked (the refusal's code);
 *   - this device was stopped by its account (`device_<kind>`, which includes
 *     the connection ended for a removal);
 *   - the stack is stopping under the call (`stack_stopped`). A request that
 *     went out and lost its answer is not that: a server may have run it.
 */
export function notActingWhy(err: unknown): string | null {
  // The account has ended on this device (a vanish): every request after it is refused here,
  // by name — a state of the stack being torn down, never a failure.
  if (err instanceof AccountEndedError) return "account_ended";
  // The door socket pool was stopped under the call (its stack is closing): a state, as a
  // stopping stack is.
  if (err instanceof DoorSocketError && err.failure === "stopped") return "door_socket_stopped";
  if (err instanceof RpcError && (isSessionBindingRefusal(err.code) || isAdmissionWait(err.code))) {
    return err.code;
  }
  const stop = deviceStopOfError(err);
  if (stop !== null) return `device_${stop}`;
  // The gateway refuses this device as revoked: its standing, not the step's failure. Whether
  // it holds is judged where the refusal is acted on (`gatewayRevocation`); every step that
  // meets it meanwhile is the same state. Asked after the settled stop, which carries the
  // same code (`ConnectionEndedForRemovalError`).
  if (err instanceof RpcError && err.code === "DEVICE_REVOKED") return err.code;
  const lost =
    err instanceof RpcError && (err.details as { answerLost?: unknown } | undefined)?.answerLost;
  return isStopError(err) && lost !== true ? "stack_stopped" : null;
}

/**
 * Why a call never left this device, or null for any other failure. Read from
 * the class (only the transport and the breaker construct them), never from the
 * message or the code: `NOT_CONNECTED` alone also means the request went out and
 * the answer was lost, which a server may have run.
 */
export function neverSentWhy(err: unknown): NeverSentWhy | "door_socket_backing_off" | null {
  if (err instanceof RequestNeverSentError || err instanceof CircuitOpenError) return err.why;
  // A door whose upgrade failed and whose backoff has not passed: nothing was tried
  // (`DoorSocketPool`), as for a breaker that is open.
  // MUTATION: read as transient — a door waiting out its backoff draws a warn per call.
  if (err instanceof DoorSocketError && err.failure === "backing_off") {
    return "door_socket_backing_off";
  }
  return null;
}

/** The code of a transient network failure, or null for any other failure. */
export function transientRpcCode(err: unknown): RpcErrorCode | null {
  return err instanceof RpcError && isTransientRpcCode(err.code) ? err.code : null;
}

/**
 * The failure of a door socket a later attempt is expected to get past (`DoorSocketPool`): an
 * upgrade that did not open or timed out, one still backing off, a socket that closed, a request
 * that timed out — or null. A door socket's failure is neither an `RpcError` nor a request never
 * sent, and was said as an ERROR. Its `stopped` is a state (`notActingWhy`),
 * and its `backing_off` was never sent (`neverSentWhy`).
 */
export function transientDoorFailure(err: unknown): string | null {
  return err instanceof DoorSocketError &&
    err.failure !== "stopped" &&
    err.failure !== "backing_off"
    ? `door_socket_${err.failure}`
    : null;
}

/**
 * Say `event` for `err`: an INFO when the call was never sent (offline is a
 * state, not a failure) or was cut off by a suspension, a WARN with the code
 * when transient, else an ERROR.
 */
export function logStepFailure(
  event: string,
  err: unknown,
  fields: Record<string, unknown> = {},
): void {
  const why = neverSentWhy(err);
  if (why !== null) {
    logger.info(STEP_NOT_SENT_EVENT, { ...fields, step: event, why });
    return;
  }
  const notActing = notActingWhy(err);
  if (notActing !== null) {
    logger.info(STEP_NOT_ACTING_EVENT, { ...fields, step: event, why: notActing });
    return;
  }
  // MUTATION: left to the transport's level — a call the app's suspension cut off is a red ERROR.
  if (isInterruption(err)) {
    logger.info(STEP_INTERRUPTED_EVENT, { ...fields, step: event, code: INTERRUPTED });
    return;
  }
  // MUTATION: the door socket's failures left out — a door that did not open is a red ERROR.
  const code = transientRpcCode(err) ?? transientDoorFailure(err);
  if (code !== null) {
    logger.warn(event, { ...fields, code, error: String(err) });
    return;
  }
  logger.error(event, err, fields);
}

/**
 * Run `step` once more when its call was cut off by the app being suspended
 * (`isInterruption`): the app runs again by the time the cut-off call fails, so the
 * step is sent again at once, with a full budget. Once only: a second
 * interruption (suspended again) is the step's failure, said at info by
 * `logStepFailure`, and the step's own next pass picks it up.
 */
export async function rerunOnceIfInterrupted<T>(event: string, step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (err) {
    if (!isInterruption(err)) throw err;
    logger.info(STEP_INTERRUPTED_EVENT, { step: event, code: INTERRUPTED, rerun: true });
    return step();
  }
}
