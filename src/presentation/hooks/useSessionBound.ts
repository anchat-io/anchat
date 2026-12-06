/**
 * Whether this session has been bound to this device in this process (DeviceSessionBinder), reactively. Until it is, the router takes
 * nothing that acts for the account from a listed device — so what the UI
 * starts for the account waits for it (`useDeviceServing`).
 */

import { useEffect, useState } from "react";

import { tryGetLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { DEVICE_SESSION_BOUND } from "@/infrastructure/auth/DeviceSessionBinder";
import { useInfraTick } from "./useInfraReactivity";

export function useSessionBound(): boolean {
  const infraTick = useInfraTick();
  const [bound, setBound] = useState(false);

  useEffect(() => {
    const infra = tryGetLocalFirstInfra();
    if (!infra) {
      setBound(false);
      return;
    }
    setBound(infra.hasBoundSession());
    return infra.emitter.on(DEVICE_SESSION_BOUND, () => setBound(infra.hasBoundSession()));
  }, [infraTick]);

  return bound;
}
