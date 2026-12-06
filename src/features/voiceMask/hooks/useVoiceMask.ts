/**
 * useVoiceMask — read & write the user's voice-modulation preference.
 *
 * Behavior:
 *   - `enabled`     : current persisted toggle state.
 *   - `isAvailable` : true when (a) native VoiceFx module is linked and
 *                     (b) tier is PREMIUM or VIP. UI uses this to show
 *                     lock chips for Free users.
 *   - `setEnabled`  : persists the flag. No-ops when not available.
 *
 * The hook does NOT itself call the native module — it only manages the
 * preference. ChatInput / MediaController read the snapshot via
 * `getVoiceMaskSnapshot()` at the moment they need to start recording,
 * so they can branch synchronously without re-rendering.
 *
 * Note: there is no per-user effect config any more. The native VoiceFx
 * module generates all DSP parameters internally per recording.
 */

import { useCallback, useEffect, useState } from "react";
import { useAuthUser } from "@/shared/hooks/useAuthUser";
import { useSubscription, canUseVoiceMask } from "@/features/subscription";
import { isVoiceFxAvailable } from "../voiceFx";
import { toggleUserSetting } from "@/core/use-cases/settings";
import { getLocalFirstInfra, tryGetLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";

interface UseVoiceMaskReturn {
  enabled: boolean;
  /** True only when native module is linked AND tier ≥ Premium. */
  isAvailable: boolean;
  /** True when the user is on a tier that could use this feature. */
  isTierAllowed: boolean;
  loading: boolean;
  setEnabled: (next: boolean) => Promise<void>;
  refresh: () => Promise<void>;
}

export function useVoiceMask(): UseVoiceMaskReturn {
  const { userId } = useAuthUser();
  const { tier } = useSubscription(userId ?? undefined);

  const [enabled, setEnabledState] = useState(false);
  const [loading, setLoading] = useState(false);

  const isTierAllowed = canUseVoiceMask(tier);
  const isAvailable = isTierAllowed && isVoiceFxAvailable();

  const refresh = useCallback(async () => {
    if (!userId) return;
    setLoading(true);
    const infra = tryGetLocalFirstInfra();
    if (!infra) {
      setLoading(false);
      return;
    }
    try {
      const settings = await infra.userSettingsRepo.findByUserId(userId);
      if (settings) {
        setEnabledState(Boolean(settings.voice_mask_enabled));
      }
    } catch (err) {
      console.warn("[useVoiceMask] refresh failed:", err);
    } finally {
      setLoading(false);
    }
  }, [userId]);

  const liveInfra = useInfra();
  useEffect(() => {
    refresh();
    if (!userId || !liveInfra) return;
    // Reconcile from the DB on any settings write (e.g. Stealth Mode master).
    return liveInfra.emitter.on(`user_settings_changed:${userId}`, () => void refresh());
  }, [refresh, userId, liveInfra]);

  const setEnabled = useCallback(
    async (next: boolean) => {
      if (!userId) return;
      // Hard guard: refuse to persist `true` when tier is not allowed. This
      // makes downgrade-during-session safe — even if the row says enabled,
      // the next read will be gated by isAvailable anyway.
      const safeNext = next && isTierAllowed;
      setEnabledState(safeNext);
      const infra = getLocalFirstInfra();
      await toggleUserSetting(
        { userId, field: "voice_mask_enabled", value: safeNext },
        {
          db: infra.db,
          userSettingsRepo: infra.userSettingsRepo,
          outbox: infra.outboxRepo,
        },
      );
    },
    [userId, isTierAllowed],
  );

  return {
    enabled,
    isAvailable,
    isTierAllowed,
    loading,
    setEnabled,
    refresh,
  };
}
