/**
 * useCallHistory Hook
 * Loads this device's call history for the current user (the history is local
 * to the device the call was on, nothing syncs it).
 * Refreshes via:
 * - DeviceEventEmitter "call:history_updated" (after a call ends here)
 * - the local `call_history_changed` emits
 */

import { useState, useCallback, useEffect, useRef } from "react";
import { DeviceEventEmitter } from "react-native";
import { useAuthUser } from "@/shared/hooks";
import {
  getCallHistory,
  deleteCallEntry,
  deleteAllCallHistory,
} from "@/calling/services/CallHistoryService";

interface UseCallHistoryReturn {
  calls: any[];
  loading: boolean;
  refresh: () => Promise<void>;
  deleteCall: (logId: string) => Promise<void>;
  deleteAll: () => Promise<void>;
}

export function useCallHistory(): UseCallHistoryReturn {
  const { userId } = useAuthUser();
  const [calls, setCalls] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The groups the listed Spaces were held in: a Space is drawn by its group's
  // name and avatar, so a change to one of these groups is a change to the list. Any other group's change — every message in it — is not.
  const spaceGroupIdsRef = useRef<Set<string>>(new Set());

  const refresh = useCallback(async () => {
    if (!userId) return;
    try {
      const history = await getCallHistory(userId, 100);
      spaceGroupIdsRef.current = new Set(
        history.filter((c: any) => c.isSpace && c.conversationId).map((c: any) => c.conversationId),
      );
      setCalls(history);
    } catch (err) {
      console.error("[useCallHistory] Refresh error:", err);
    } finally {
      setLoading(false);
    }
  }, [userId]);

  // Initial load
  useEffect(() => {
    refresh();
  }, [refresh]);

  // Listen for local call:history_updated events
  useEffect(() => {
    const sub = DeviceEventEmitter.addListener("call:history_updated", () => {
      // Small delay to let DB write propagate (for callee)
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = setTimeout(refresh, 1500);
    });
    return () => {
      sub.remove();
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    };
  }, [refresh]);

  // Subscribe to PubSub calls topic for real-time updates from remote
  useEffect(() => {
    if (!userId) return;

    let unsubscribe: (() => void) | null = null;
    let unsubscribeGroups: (() => void) | null = null;
    let unsubscribeUsers: (() => void) | null = null;

    (async () => {
      try {
        // Local-first: react to call_history change events fired by the
        // apply handlers (call.ended / call.deleted-all etc).
        const { getLocalFirstInfra } = await import("@/infrastructure/CompositionRoot");
        const infra = getLocalFirstInfra();
        unsubscribe = infra.emitter.on("call_history_changed", () => {
          // Coalesce — a sync-delta replay can fire this hundreds of times in a
          // burst (one per call.started/ended). Without debouncing, each fired a
          // full getCallHistory() re-query. Reuse the shared timer
          // (same as the call:history_updated listener) so a burst collapses to
          // ONE trailing refresh.
          if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
          refreshTimerRef.current = setTimeout(refresh, 250);
        });
        // A fresh device's snapshot lands the calls before the groups they were
        // held in. Without this the Space reads as an unnamed group until the
        // next unrelated refresh. Payload-less = a bulk change (snapshot,
        // reconcile): always re-read.
        unsubscribeGroups = infra.emitter.on<{ conversationId?: string }>(
          "conversations_changed",
          payload => {
            const id = payload?.conversationId;
            if (id !== undefined && !spaceGroupIdsRef.current.has(id)) return;
            if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
            refreshTimerRef.current = setTimeout(refresh, 250);
          },
        );
        // A caller's profile that lands after the row names them at last: the
        // profile apply says `users_changed` (ProfileSync), and without it the
        // entry kept its placeholder until the next call.
        unsubscribeUsers = infra.emitter.on("users_changed", () => {
          if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
          refreshTimerRef.current = setTimeout(refresh, 250);
        });
      } catch (err) {
        // Infra not bootstrapped yet — skip; the next refresh on focus will pick state up.
      }
    })();

    return () => {
      if (unsubscribe) unsubscribe();
      if (unsubscribeGroups) unsubscribeGroups();
      if (unsubscribeUsers) unsubscribeUsers();
    };
  }, [userId, refresh]);

  const deleteCall = useCallback(
    async (logId: string) => {
      if (!userId) return;
      await deleteCallEntry(logId, userId);
      setCalls(prev => prev.filter((c: any) => c.logId !== logId));
    },
    [userId],
  );

  const deleteAll = useCallback(async () => {
    if (!userId) return;
    await deleteAllCallHistory(userId);
    setCalls([]);
  }, [userId]);

  return { calls, loading, refresh, deleteCall, deleteAll };
}
