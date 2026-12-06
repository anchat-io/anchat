/**
 * The gateway's admission of THIS device's session, beside AnChat's own
 * (the namespace device policy `function`).
 *
 * Two facts, and the app keeps them apart:
 *
 *   - AnChat's admission: a signed roster this device verified lists it. `useThisDeviceStanding` is its record.
 *   - The gateway's admission: the session the device calls with is a full one.
 *     Until one of the namespace's functions says so (`approve_device`, called
 *     by the roster writer that lists the device), the
 *     gateway holds the session RESTRICTED: it reaches the join and recovery
 *     functions and the account's own session, and every other route and
 *     function answers 403 `DEVICE_PENDING_APPROVAL`. The seed alone gets a
 *     device no further than that — it cannot list the account's devices or
 *     revoke them.
 *
 * The restricted access token already held stays restricted until it expires.
 * What turns it into a full one is a REFRESH after the approval, so this module
 * does one, and then reads what the gateway answered (`device_state`). It never
 * assumes: a refresh that left the session pending is an error that says so,
 * not a quiet success the next call finds out about.
 */

import type { DeviceState } from "@orama-network/orama";

import { DEVICE_PENDING_APPROVAL } from "@/auth/devicePendingApproval";

export { DEVICE_PENDING_APPROVAL };

/**
 * This device is admitted by AnChat and the gateway still holds its session
 * restricted — after a refresh that was meant to end it. Not final: the
 * approval lands at the gateway moments after the roster commits, and the
 * caller's own loop (the admission poll) asks again.
 */
export class GatewayAdmissionPendingError extends Error {
  readonly code = DEVICE_PENDING_APPROVAL;
  constructor() {
    super(
      "this device is approved, but the server has not yet opened your account to it — trying again",
    );
    this.name = "GatewayAdmissionPendingError";
  }
}

interface GatewayAdmissionDeps {
  /** A refresh of the session now (single-flight; the one owner of the refresh token). */
  refresh: () => Promise<void>;
  /** What the session says about its device: pending, active, or undefined for a session bound to none. */
  readState: () => Promise<DeviceState | undefined>;
}

/**
 * AnChat has just admitted this device: refresh the session and require that
 * the gateway now holds it as a full one. Resolves when it does, throws
 * `GatewayAdmissionPendingError` when the refresh left it pending, and lets a
 * refresh that FAILED throw its own error — a failed refresh is not "still
 * pending", and the caller must be able to tell the two.
 *
 * Only `pending` is a refusal: a session that carries no device state at all
 * (a namespace not on the `function` policy) has nothing to wait for.
 */
export async function becomeActiveAtGateway(deps: GatewayAdmissionDeps): Promise<void> {
  await deps.refresh();
  if ((await deps.readState()) === "pending") throw new GatewayAdmissionPendingError();
}

/** What the admission use cases take, so a test supplies its own. */
export interface GatewayAdmission {
  becomeActive: () => Promise<void>;
}
