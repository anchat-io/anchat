/**
 * useCallsDisabledGlobal — the owner's global "Don't accept calls" flag. Its truth
 * is the account's own `calls-off` record, projected into
 * user_settings.calls_disabled_global; the server holds only a flag on the
 * account's mailboxes (`mailbox.rings-off`), never in a profile. Reads the local
 * settings row, re-reads on `user_settings_changed` for the owner, and toggles
 * through the toggleCallsDisabledGlobal use-case (record + queued op).
 *
 * The returned `enabled` is sourced ONLY from the DB flag. Every tier may turn it
 * on, so the row never reads the subscription tier.
 */

import { useCallback, useEffect, useState } from "react";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";

interface UseCallsDisabledGlobalReturn {
  enabled: boolean;
  setEnabled: (next: boolean) => Promise<void>;
  busy: boolean;
}

export function useCallsDisabledGlobal(
  userId: string | null | undefined,
): UseCallsDisabledGlobalReturn {
  const [enabled, setEnabledState] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!userId) return;
    try {
      const row = await getLocalFirstInfra().userSettingsRepo.findByUserId(userId);
      setEnabledState(Number(row?.calls_disabled_global) === 1);
    } catch {
      /* infra not ready — re-runs on the emitter */
    }
  }, [userId]);

  const liveInfra = useInfra();
  useEffect(() => {
    if (!userId || !liveInfra) return;
    void load();
    return liveInfra.emitter.on(`user_settings_changed:${userId}`, () => void load());
  }, [userId, load, liveInfra]);

  const setEnabled = useCallback(
    async (next: boolean) => {
      if (!userId || busy) return;
      setBusy(true);
      setEnabledState(next); // optimistic; the emitter reload confirms/corrects
      try {
        const infra = getLocalFirstInfra();
        const { toggleCallsDisabledGlobal } = await import("@/core/use-cases/settings");
        await toggleCallsDisabledGlobal(
          { enabled: next },
          { db: infra.db, records: infra.accountRecords, outbox: infra.outboxRepo },
        );
      } catch (e) {
        setEnabledState(!next); // revert on failure
        console.warn("[useCallsDisabledGlobal] toggle failed:", e);
      } finally {
        setBusy(false);
      }
    },
    [userId, busy],
  );

  return { enabled, setEnabled, busy };
}
