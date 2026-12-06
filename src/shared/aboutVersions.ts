/**
 * What the About row of Settings says. Pure.
 *
 * Two versions, each read from where it is true: the app's NATIVE version and
 * build (what the store and device attestation know, not package.json's), and the
 * namespace gateway's own (`GET /v1/version`, read at connect). A value that is
 * absent is said as absent: "not read yet" (the ask has not been answered) and
 * "unknown" (it was asked and gave no version, or the native module reports
 * none) are two texts, never a guessed or zero version.
 */

import type { GatewayVersionState } from "@/infrastructure/gateway/GatewayVersion";

export const VERSION_NOT_READ_YET = "not read yet";
export const VERSION_UNKNOWN = "unknown";

/** "v1.4.2 (build 87)", or what is missing of it. */
export function appVersionText(version: string | null, build: string | null): string {
  if (!version && !build) return VERSION_UNKNOWN;
  if (!version) return `build ${build}`;
  return build ? `v${version} (build ${build})` : `v${version}`;
}

/** The gateway's version as it says it; a "v" is added to a number, not to "dev". */
export function gatewayVersionText(state: GatewayVersionState): string {
  switch (state.kind) {
    case "pending":
      return VERSION_NOT_READ_YET;
    case "failed":
      return VERSION_UNKNOWN;
    case "known":
      return /^\d/.test(state.version) ? `v${state.version}` : state.version;
  }
}
