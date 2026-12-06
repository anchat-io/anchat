/**
 * useMissedCallsUnseen — feeds the Calls tab red-dot badge.
 *
 * Returns whether this device has any MISSED incoming call the user hasn't
 * surfaced yet (opened the Calls tab since it arrived). Reactive on
 * `call_history_changed`, so the dot appears the instant a missed call syncs
 * and clears when `markMissedCallsSeen` runs (Calls screen focus). Per-device
 * by design — the missed call is shared across devices, the "seen" marker is
 * local (0017_call_history_seen).
 */

import { useState, useEffect, useCallback, useRef } from "react";
import { useAuthUser } from "@/shared/hooks";
import { countUnseenMissedCalls } from "@/calling/services/CallHistoryService";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";

export function useMissedCallsUnseen(): { hasUnseen: boolean; count: number } {
  const { userId } = useAuthUser();
  const [count, setCount] = useState(0);
  const mountedRef = useRef(true);
  // Re-runs the subscription when the infra arrives or goes.
  const infra = useInfra();

  const refresh = useCallback(async () => {
    if (!userId) {
      setCount(0);
      return;
    }
    const n = await countUnseenMissedCalls(userId);
    if (mountedRef.current) setCount(n);
  }, [userId]);

  useEffect(() => {
    mountedRef.current = true;
    void refresh();
    const off = infra?.emitter.on("call_history_changed", () => {
      void refresh();
    });
    return () => {
      mountedRef.current = false;
      off?.();
    };
  }, [refresh, infra]);

  return { hasUnseen: count > 0, count };
}
