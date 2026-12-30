/** The production app's infrastructure hooks: none. The bundle check finds the sentinel. */
import type { DevInfra } from "../devInfraTypes";

export const devInfra: DevInfra = {
  sentinel: "ANCHAT_VARIANT_INFRA_SENTINEL_PRODUCTION",
  prekeyClaimOnly: null,
};
