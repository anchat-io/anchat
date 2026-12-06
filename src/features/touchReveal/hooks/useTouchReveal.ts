/**
 * useTouchReveal — read & write the user's Touch Reveal master
 * preference. State is shared across every consumer via
 * `touchRevealStore` so that a toggle in Settings is reflected
 * instantly in the global `TouchRevealProvider` (and every
 * `PrivacyShield`) — no app restart needed.
 *
 * Tier-gated: PREMIUM/VIP only. The setter refuses to persist `true` on a
 * disallowed tier (defense-in-depth on top of the UI lock chip).
 */

import { useCallback, useEffect, useState } from "react";
import { useAuthUser } from "@/shared/hooks/useAuthUser";
import { useSubscription, canUseTouchReveal } from "@/features/subscription";
import { touchRevealStore, useMasterEnabled } from "../touchRevealStore";
import { toggleUserSetting } from "@/core/use-cases/settings";
import { getLocalFirstInfra, tryGetLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";

interface UseTouchRevealReturn {
  enabled: boolean;
  isTierAllowed: boolean;
  loading: boolean;
  setEnabled: (next: boolean) => Promise<void>;
  refresh: () => Promise<void>;
}

export function useTouchReveal(): UseTouchRevealReturn {
  const { userId } = useAuthUser();
  const { tier } = useSubscription(userId ?? undefined);

  const enabled = useMasterEnabled();
  const [loading, setLoading] = useState(false);

  const isTierAllowed = canUseTouchReveal(tier);

  const refresh = useCallback(async () => {
    if (!userId) {
      touchRevealStore.reset();
      return;
    }
    setLoading(true);
    // Skip the read silently when infra hasn't bootstrapped yet — the next
    // refresh after sign-in completes will populate the store.
    const infra = tryGetLocalFirstInfra();
    if (!infra) {
      setLoading(false);
      return;
    }
    try {
      const settings = await infra.userSettingsRepo.findByUserId(userId);
      if (settings) {
        touchRevealStore.setMaster(Boolean(settings.touch_reveal_enabled));
      }
    } catch (err) {
      console.warn("[useTouchReveal] refresh failed:", err);
    } finally {
      setLoading(false);
    }
  }, [userId]);

  const liveInfra = useInfra();
  useEffect(() => {
    refresh();
    if (!userId || !liveInfra) return;
    // Reconcile from the DB whenever ANY settings write lands (e.g. the
    // Stealth Mode master flips this flag) — single source of truth.
    return liveInfra.emitter.on(`user_settings_changed:${userId}`, () => void refresh());
  }, [refresh, userId, liveInfra]);

  const setEnabled = useCallback(
    async (next: boolean) => {
      if (!userId) return;
      const safeNext = next && isTierAllowed;
      touchRevealStore.setMaster(safeNext);
      try {
        const infra = getLocalFirstInfra();
        await toggleUserSetting(
          { userId, field: "touch_reveal_enabled", value: safeNext },
          {
            db: infra.db,
            userSettingsRepo: infra.userSettingsRepo,
            outbox: infra.outboxRepo,
          },
        );
      } catch (err) {
        console.warn("[useTouchReveal] setEnabled toggle failed:", err);
      }
    },
    [userId, isTierAllowed],
  );

  return {
    enabled,
    isTierAllowed,
    loading,
    setEnabled,
    refresh,
  };
}
