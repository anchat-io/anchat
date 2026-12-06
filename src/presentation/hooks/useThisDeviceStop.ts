/**
 * Can THIS device still act for its account — and if not, why?
 *
 * The own-roster review records it (`own_roster_seen.self_revoked_at` /
 * `self_displaced_at`), and from then on nothing is sealed here
 * (`DeviceRemovedError` / `DeviceDisplacedError`). The composer says so in
 * place, for as long as it is true — a one-off alert followed by a silent
 * failed bubble on every later send left the user guessing why.
 *
 * It is the stop kinds of the stack's published standing: the same
 * records in the same order as `thisDeviceStop`, read once by the stack as a job
 * of its lifetime instead of by every mounted screen.
 */

import { useMemo } from "react";

import type { ThisDeviceStop } from "@/infrastructure/crypto/deviceRemoved";
import { useThisDeviceStanding } from "./useThisDeviceStanding";

export function useThisDeviceStop(): ThisDeviceStop | null {
  const standing = useThisDeviceStanding();
  return useMemo(() => {
    if (!standing) return null;
    switch (standing.kind) {
      case "vanished":
      case "removed":
      case "displaced":
      case "lapsed":
        return { kind: standing.kind, at: standing.at };
      default:
        return null;
    }
  }, [standing]);
}
