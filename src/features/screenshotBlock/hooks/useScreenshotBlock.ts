/**
 * useScreenshotBlock — read & write the user's screenshot-protection
 * preference.
 *
 * The flag means: "Any DM with me secures the screen on BOTH devices (no
 * screenshots)." It is a PUBLIC PROFILE flag on the `users` table (synced to
 * contacts via the profile/account sync), NOT a private `user_settings` flag —
 * because the OTHER party's device must learn about it to enforce it. This
 * mirrors `ghost_trail_enabled` (Ghost Trail) end-to-end. Enforcement happens
 * on each device via `useChatScreenshotGuard`, which reads the participants'
 * synced `users.screenshot_block_enabled`.
 *
 * Tier-gated: Premium/VIP only (enforced server-side in user-profile-update;
 * the hook also refuses to persist `true` on a disallowed tier as a UX guard).
 */

import { useCallback, useEffect, useState } from "react";
import { useAuthUser } from "@/shared/hooks/useAuthUser";
import { useSubscription, canUseScreenshotBlock } from "@/features/subscription";
import { toggleScreenshotBlock } from "@/core/use-cases/settings";
import { getLocalFirstInfra, tryGetLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";

interface UseScreenshotBlockReturn {
  enabled: boolean;
  isTierAllowed: boolean;
  loading: boolean;
  setEnabled: (next: boolean) => Promise<void>;
  refresh: () => Promise<void>;
}

export function useScreenshotBlock(): UseScreenshotBlockReturn {
  const { userId } = useAuthUser();
  const { tier } = useSubscription(userId ?? undefined);

  const [enabled, setEnabledState] = useState(false);
  const [loading, setLoading] = useState(false);

  const isTierAllowed = canUseScreenshotBlock(tier);

  const refresh = useCallback(async () => {
    if (!userId) return;
    setLoading(true);
    const infra = tryGetLocalFirstInfra();
    if (!infra) {
      setLoading(false);
      return;
    }
    try {
      const user = await infra.userRepo.findById(userId);
      if (user) {
        setEnabledState(
          Number((user as { screenshot_block_enabled?: number }).screenshot_block_enabled) === 1,
        );
      }
    } catch (err) {
      console.warn("[useScreenshotBlock] refresh failed:", err);
    } finally {
      setLoading(false);
    }
  }, [userId]);

  const liveInfra = useInfra();
  useEffect(() => {
    refresh();
    if (!userId || !liveInfra) return;
    // Profile flag lives on the `users` row → reconcile on any users_changed
    // (own toggle, Stealth Mode master, or a synced profile update).
    return liveInfra.emitter.on(`users_changed`, () => void refresh());
  }, [refresh, userId, liveInfra]);

  const setEnabled = useCallback(
    async (next: boolean) => {
      if (!userId) return;
      const safeNext = next && isTierAllowed;
      setEnabledState(safeNext);
      const infra = getLocalFirstInfra();
      await toggleScreenshotBlock(
        { userId, enabled: safeNext },
        { db: infra.db, userRepo: infra.userRepo, outbox: infra.outboxRepo },
      );
      // `toggleScreenshotBlock` writes the users row inside its tx and emits
      // `users_changed` on commit, so any open ChatScreen re-evaluates the
      // guard immediately; the server copy goes out as `user-settings.update` and
      // the peers' copy as `profile.publish` (the encrypted `full` profile).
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
