/**
 * The live wiring of the gateway's admission of THIS device's session
 * (`gatewayAdmissionState.ts` says what it is and why): the session manager
 * refreshes, the connection layer's SDK client says what the gateway answered.
 */

import type { DeviceState } from "@orama-network/orama";

import { getJwtSessionManager } from "@/infrastructure/auth";
import { getConnectionLayer } from "@/infrastructure/sync/connection";
import {
  becomeActiveAtGateway,
  type GatewayAdmission,
} from "@/infrastructure/auth/gatewayAdmissionState";

/** What the session says about its device: pending, active, or undefined for a session bound to none. */
function readGatewayDeviceState(): Promise<DeviceState | undefined> {
  return getConnectionLayer().getClient().auth.deviceState();
}

/** The live one. */
export const gatewayAdmission: GatewayAdmission = {
  becomeActive: () =>
    becomeActiveAtGateway({
      refresh: () => getJwtSessionManager().requestRefresh(),
      readState: readGatewayDeviceState,
    }),
};
