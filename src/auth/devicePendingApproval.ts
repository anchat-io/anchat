/**
 * The gateway's refusal of a PENDING device's restricted session (the namespace device policy `function`). Pure.
 *
 * Two refusals sound alike and are not the same fact, and the app keeps them
 * apart (by name, never by text):
 *
 *   DEVICE_PENDING            AnChat's own router: no roster this device
 *                             verified lists it yet. The
 *                             device is waiting for an approval or a recovery.
 *   DEVICE_PENDING_APPROVAL   The GATEWAY: the session this call came in on is
 *                             the restricted one of a device the namespace has
 *                             yet to admit. 403, with the device's id, on any
 *                             route or function that is not open to it.
 *
 * The second is not final for a device AnChat has admitted. The roster that
 * lists a device is committed before the gateway is told to open its session,
 * and the access token held stays the restricted one until a refresh — so a
 * call made in that window is refused this way and succeeds after the refresh.
 * For a device AnChat has NOT admitted it is the rule working: the seed alone
 * reaches the join and recovery functions and nothing else.
 */

export const DEVICE_PENDING_APPROVAL = "DEVICE_PENDING_APPROVAL";

/** Whether a refusal is the gateway's, as Orama gives it: the code AND the 403. */
export function isDevicePendingApprovalRefusal(code: unknown, status: unknown): boolean {
  return code === DEVICE_PENDING_APPROVAL && status === 403;
}

/**
 * Whether a refused response's BODY is the gateway's pending-device refusal: the
 * JSON body's `code` and the status. A body that is not JSON is not that answer.
 * For the routes that answer with the response itself rather than a typed SDK
 * error (the push registration).
 */
export function bodyIsDevicePendingApproval(text: string, status: number): boolean {
  let code: unknown;
  try {
    code = (JSON.parse(text) as { code?: unknown }).code;
  } catch {
    return false;
  }
  return isDevicePendingApprovalRefusal(code, status);
}
