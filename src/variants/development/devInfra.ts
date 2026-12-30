/**
 * The development app's infrastructure hooks (`@variant/dev-infra`, `scripts/metro-variants.cjs`):
 * in its bundle alone. The production app's bundle holds none of this directory.
 */
import type { DevInfra } from "../devInfraTypes";
import { makeDoorPrekeyClaimOnly } from "./prekeyClaimOnly";

export const devInfra: DevInfra = {
  sentinel: "ANCHAT_VARIANT_INFRA_SENTINEL_DEVELOPMENT",
  prekeyClaimOnly: makeDoorPrekeyClaimOnly,
};
