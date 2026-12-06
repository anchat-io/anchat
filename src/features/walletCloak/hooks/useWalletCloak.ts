/**
 * useWalletCloak — read and write the user's Wallet Cloak switch.
 *
 * Wallet Cloak keeps you out of your friends' send-crypto list. The flag lives in
 * the private user_settings row and is enforced on the server by user-wallets —
 * the only channel through which a friend's address reaches anyone — so this hook
 * only has to store the choice; nothing on the device hides anything.
 *
 * Re-reads on every `user_settings_changed` so the Stealth Mode master, a sync
 * from another device and this switch never disagree.
 *
 * Tier-gated: PREMIUM/VIP only. The setter refuses to persist `true` on a
 * disallowed tier (defense-in-depth on top of the UI lock chip and the server's
 * own gate).
 */

import { useCallback, useEffect, useState } from "react";
import { useAuthUser } from "@/shared/hooks/useAuthUser";
import { useSubscription, canUseWalletCloak } from "@/features/subscription";
import { toggleUserSetting } from "@/core/use-cases/settings";
import { getLocalFirstInfra, tryGetLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { logger } from "@/infrastructure/logger";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";

interface UseWalletCloakReturn {
  enabled: boolean;
  isTierAllowed: boolean;
  setEnabled: (next: boolean) => Promise<void>;
}

export function useWalletCloak(): UseWalletCloakReturn {
  const { userId } = useAuthUser();
  const { tier } = useSubscription(userId ?? undefined);
  const [enabled, setEnabledState] = useState(false);
  const isTierAllowed = canUseWalletCloak(tier);

  const refresh = useCallback(async () => {
    if (!userId) {
      setEnabledState(false);
      return;
    }
    const infra = tryGetLocalFirstInfra();
    if (!infra) return;
    try {
      const settings = await infra.userSettingsRepo.findByUserId(userId);
      setEnabledState(Number(settings?.wallet_cloak_enabled) === 1);
    } catch (err) {
      logger.warn("wallet_cloak.refresh_failed", {
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }, [userId]);

  const liveInfra = useInfra();
  useEffect(() => {
    void refresh();
    if (!userId || !liveInfra) return;
    return liveInfra.emitter.on(`user_settings_changed:${userId}`, () => void refresh());
  }, [refresh, userId, liveInfra]);

  const setEnabled = useCallback(
    async (next: boolean) => {
      if (!userId) return;
      const safeNext = next && isTierAllowed;
      setEnabledState(safeNext);
      const infra = getLocalFirstInfra();
      await toggleUserSetting(
        { userId, field: "wallet_cloak_enabled", value: safeNext },
        { db: infra.db, userSettingsRepo: infra.userSettingsRepo, outbox: infra.outboxRepo },
      );
    },
    [userId, isTierAllowed],
  );

  return { enabled, isTierAllowed, setEnabled };
}
