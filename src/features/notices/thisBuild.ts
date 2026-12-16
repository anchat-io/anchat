/**
 * This build, as a notice announcing a new build judges it: read at the moment
 * from the build's own configuration, never from a notice.
 */

import * as Application from "expo-application";
import { ENV } from "@/config/env";
import type { BuildFacts } from "./updateOffer";

export function thisBuild(): BuildFacts {
  return {
    CHANNEL: ENV.CHANNEL,
    IS_DEVELOPMENT_VARIANT: ENV.IS_DEVELOPMENT_VARIANT,
    STORE_PAGE: ENV.STORE_PAGE,
    installedBuild: Application.nativeBuildVersion,
  };
}
