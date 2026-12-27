/**
 * useDeviceAccountTierSync — keeps the account-picker's cached tier badge fresh.
 *
 * The device-account `tier` (SeedStorage device registry) is a DISPLAY snapshot
 * written by `saveLastAccount` at login time. But at login the NFT / subscription
 * data hasn't synced to local SQLite yet — especially on a fresh import/re-login,
 * where `nft.reconcile` + `sync.backfill` are still in flight — so
 * `resolveTier(self)` reads cold local data and returns FREE. That stale FREE is
 * stored on the device account and NEVER re-written, so the "Choose an account"
 * picker shows no VIP/Premium seal even for a paid user (reproduced devnet +
 * testnet).
 *
 * This hook closes that gap: once infra is ready — and again whenever the user's
 * own row (`users_changed`, carries NFT tier in preferences) or subscription
 * (`subscription_changed`) syncs — it re-resolves the SELF tier and writes it
 * back to the device account. So the moment `nft.reconcile` lands and the profile
 * update applies, the picker badge self-corrects. It only writes when the tier
 * actually changes (a display cache — no need to hammer the phone store).
 *
 * Mounted next to `useNftTierReconciliation` in AuthProvider (same
 * "authenticated + infra-ready" slot).
 */

import { useEffect, useRef } from "react";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { subscriptionService } from "@/features/subscription/services/SubscriptionService";
import { SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";
import { authStore } from "@/state/stores/authStore";
import { logger } from "@/infrastructure/logger";
import type { Tier } from "@/features/subscription/types";

interface UseDeviceAccountTierSyncOptions {
  userId: string | undefined;
  ready: boolean; // infra ready
}

export function useDeviceAccountTierSync({ userId, ready }: UseDeviceAccountTierSyncOptions): void {
  // The tier last written, and for which root: an account switch never skips the new root's write.
  const lastWrittenRef = useRef<{ rootId: string; tier: Tier } | null>(null);

  useEffect(() => {
    if (!userId || !ready) return;
    let cancelled = false;
    let infra;
    try {
      infra = getLocalFirstInfra();
    } catch {
      return;
    }

    // `fresh`: a sync woken by a change notification reads through the write
    // connection, which is the only one guaranteed to hold the write that woke
    // it. The first sync, once infra is ready, is a plain read.
    const sync = async (fresh: boolean) => {
      try {
        const rootId = authStore.getState().rootId;
        if (!rootId) return;
        // The badge is a display cache and this hook outlives nothing: once the
        // effect is torn down there is no account whose tier this would be.
        // Checked before the read as well as after it, because the read is what
        // used to arrive at a database that had been closed underneath it.
        if (cancelled) return;
        const { tier } = await subscriptionService.resolveTier(userId, { fresh });
        const last = lastWrittenRef.current;
        if (cancelled || (last?.rootId === rootId && last.tier === tier)) return;
        // Partial update — merges onto the existing device account by rootId,
        // leaving its names and avatar intact. An update only: an account erased
        // while this ran is not brought back (updateDeviceAccount).
        // Remembered only once written: a refused or failed write is asked again next time.
        // MUTATION: remembered before the write — a refused write is never retried.
        if (await SeedStorage.updateDeviceAccount({ rootId, userId, tier })) {
          lastWrittenRef.current = { rootId, tier };
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // A local DB that is gone is not a failure to resolve the tier — it is
        // there being no account left to resolve it for, and it needs its own
        // name: reported as one warn with the other causes, it looked like the
        // tier query itself was broken. The gate is server-authoritative either
        // way, so neither is surfaced to the user; the log must still tell them
        // apart.
        if (/not initialized/.test(message)) {
          logger.info("device_account.tier_sync_skipped_db_closed", { userId });
          return;
        }
        // Best-effort display cache — the tier gate is server-authoritative.
        logger.warn("device_account.tier_sync_failed", { err: message });
      }
    };

    void sync(false); // initial resolve once infra is ready

    const isSelf = (p: unknown) => {
      const changed = (p as { userId?: string } | undefined)?.userId;
      return !changed || changed === userId;
    };
    const offUser = infra.emitter.on("users_changed", p => {
      if (isSelf(p)) void sync(true);
    });
    const offSub = infra.emitter.on("subscription_changed", p => {
      if (isSelf(p)) void sync(true);
    });

    return () => {
      cancelled = true;
      offUser();
      offSub();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, ready]);
}
