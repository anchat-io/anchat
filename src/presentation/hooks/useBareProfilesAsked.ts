/**
 * The people a list draws — a group's members, the people asking to join it — whose row holds no
 * profile are asked for again while the list is on screen (`ProfileSync.requestBareShown`: only
 * the bare rows, each at most once per retry window). A requester read before their first
 * publish landed was drawn as nobody until something unrelated swept; the list the admin is
 * looking at now asks for them itself.
 */
import { useEffect } from "react";

import { useInfra } from "@/presentation/hooks/useInfraReactivity";

export function useBareProfilesAsked(userIds: readonly string[]): void {
  const infra = useInfra();
  // One key per set of ids: a redraw with the same people asks nothing.
  const key = [...new Set(userIds)].sort().join(",");
  useEffect(() => {
    if (!infra || key === "") return;
    infra.profileSync.requestBareShown(key.split(","));
  }, [infra, key]);
}
