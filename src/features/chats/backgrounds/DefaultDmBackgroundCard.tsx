/**
 * DefaultDmBackgroundCard — the user's default background for DIRECT messages,
 * shown in Settings.
 *
 * Scope is deliberately narrow and the copy in Settings says so:
 *   - it applies to DMs that have made no choice of their own;
 *   - a single DM can still be given its own background from that chat's
 *     profile, and that always wins;
 *   - groups are unaffected — a group's background is one shared value its
 *     admin picks for the whole membership.
 *
 * Owns its own state and the picker modal, and renders through the host's
 * `renderTrigger` so it matches the Settings rows around it rather than
 * imposing markup of its own.
 */

import React, { useCallback, useEffect, useState } from "react";

import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { applyDefaultDmBackgroundToAll, setDefaultDmBackground } from "@/core/use-cases/settings";

import { logger } from "@/infrastructure/logger";
import type { Tier } from "@/features/subscription/types";

import { BackgroundPickerModal } from "./BackgroundPickerModal";
import { canSelectBackground, findBackground } from "./catalog";
import type { BackgroundDesign } from "./catalog";

interface DefaultDmBackgroundCardProps {
  userId: string | null | undefined;
  tier: Tier;
  renderTrigger: (args: { open: () => void; valueLabel: string }) => React.ReactNode;
}

export function DefaultDmBackgroundCard({
  userId,
  tier,
  renderTrigger,
}: DefaultDmBackgroundCardProps) {
  const [backgroundId, setBackgroundId] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);

  // Null once the account's stack is torn down under the open Settings.
  const liveInfra = useInfra();

  useEffect(() => {
    if (!userId || !liveInfra) return;
    let cancelled = false;

    const read = async () => {
      const row = await liveInfra.userSettingsRepo.findByUserId(userId);
      if (!cancelled) setBackgroundId(row?.dm_background_id ?? null);
    };

    void read();
    const dispose = liveInfra.emitter.on(`user_settings_changed:${userId}`, () => void read());
    return () => {
      cancelled = true;
      dispose();
    };
  }, [userId, liveInfra]);

  const onSelect = useCallback(
    async (design: BackgroundDesign | null) => {
      if (!userId) return;
      if (design && !canSelectBackground(tier, design)) return;
      const infra = getLocalFirstInfra();
      await setDefaultDmBackground(
        { userId, backgroundId: design?.id ?? null },
        { db: infra.db, userSettingsRepo: infra.userSettingsRepo, outbox: infra.outboxRepo },
      );
    },
    [userId, tier],
  );

  const applyToAll = useCallback(async () => {
    if (!userId) return;
    const infra = getLocalFirstInfra();
    await applyDefaultDmBackgroundToAll({ db: infra.db, records: infra.accountRecords });
  }, [userId]);

  const current = findBackground(backgroundId);

  return (
    <>
      {renderTrigger({
        open: () => setPickerOpen(true),
        valueLabel: current?.name ?? "Default",
      })}
      <BackgroundPickerModal
        visible={pickerOpen}
        onClose={() => setPickerOpen(false)}
        currentId={backgroundId}
        tier={tier}
        onSelect={design => {
          // An event handler is the end of the promise chain — there is no
          // caller left to propagate to, so a rejection here would vanish
          // silently. Surface it.
          onSelect(design).catch(err =>
            logger.error("[DefaultDmBackground] set failed", { error: String(err) }),
          );
        }}
        // Presence of this prop makes the picker ask "apply to all DMs?"
        // inside its own sheet before closing — see BackgroundPickerModal for
        // why the question cannot be a sibling modal here.
        onApplyToAll={() => {
          applyToAll().catch(err =>
            logger.error("[DefaultDmBackground] apply-to-all failed", { error: String(err) }),
          );
        }}
      />
    </>
  );
}
