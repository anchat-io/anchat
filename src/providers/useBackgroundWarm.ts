/**
 * useBackgroundWarm — fills what the Wallet and the own Profile (Settings)
 * screens read first, before the person opens them.
 *
 * Starts on the two events a warm has and no others: the device SERVING its
 * account (`ready`, never `live` alone: the server refuses a non-member device
 * the tier and the avatar) and the app returning to the foreground, where a
 * screen is warmed again only when its last warm is older than the stale window
 * (`warmGate`). No timer, no polling.
 *
 * Each pass is a job of the account's stack (`infra.runJob` →
 * `InfraLifetime.run`): it holds no lane turn and no sync topic, a quiesce waits
 * for it, and it does not start once the stack is closing. A pass that fails is
 * logged by name (`wallet.warm_failed`, `profile.warm_failed`) and leaves its key
 * not-warm, so the next foreground tries again. What each pass fills, and what it
 * leaves to the screen, is in `walletWarm.ts` and `ownProfileWarm.ts`.
 */

import { useEffect } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { SeedStorage } from "@/data/crypto";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { subscribeLockAppState } from "@/features/auth/appLock/lockAppStateSource";
import { subscriptionService } from "@/features/subscription";
import {
  fetchEvmTokens,
  fetchSolanaTokens,
  loadBalanceCache,
  mergePreservingPrice,
  saveBalanceCache,
  tokensEqual,
} from "@/features/wallet/hooks/useWalletBalance";
import {
  walletAddressesCacheKey,
  walletWarmGate,
  walletWarmKey,
  warmWallet,
  type WalletWarmAddresses,
} from "@/features/wallet/warm/walletWarm";
import {
  ownProfileWarmGate,
  profileWarmKey,
  warmOwnProfile,
} from "@/features/settings/warm/ownProfileWarm";
import { ownAvatarOf } from "@/shared/ownAvatar";
import { getCachedAvatarUri } from "@/shared/avatarCache";
import { activeMediaAccount } from "@/shared/mediaPaths";
import {
  loadUserAvatarFile,
  sessionAvatarUriCache,
  userAvatarCacheKey,
} from "@/ui/UserAvatar/avatarFetch";
import type { WarmReason } from "@/shared/warm/warmGate";
import { logger } from "@/infrastructure/logger";

interface UseBackgroundWarmOptions {
  userId: string | undefined;
  ready: boolean; // the device serves the account
}

export function useBackgroundWarm({ userId, ready }: UseBackgroundWarmOptions): void {
  const infra = useInfra();

  useEffect(() => {
    if (!userId || !ready || !infra) return;
    const walletKey = walletWarmKey(userId);
    const profileKey = profileWarmKey(userId);

    const warmTheWallet = (reason: WarmReason) => {
      if (!walletWarmGate.begin(walletKey, reason)) return;
      infra.runJob(
        `wallet.warm.${reason}`,
        async () => {
          try {
            await warmWallet({
              tier: async () => (await subscriptionService.resolveTier(userId)).tier,
              cachedAddresses: async (): Promise<WalletWarmAddresses | null> => {
                const rootId = await SeedStorage.getActiveWallet();
                if (!rootId) return null;
                const raw = await AsyncStorage.getItem(walletAddressesCacheKey(rootId));
                return raw ? (JSON.parse(raw) as WalletWarmAddresses) : null;
              },
              fetchSol: async address => (await fetchSolanaTokens(address)).tokens,
              fetchEvm: fetchEvmTokens,
              loadCache: loadBalanceCache,
              saveCache: saveBalanceCache,
              merge: mergePreservingPrice,
              equal: tokensEqual,
              log: {
                info: (event, fields) => logger.info(event, fields),
                warn: (event, fields) => logger.warn(event, fields),
              },
            });
            walletWarmGate.finish(walletKey);
          } catch (err) {
            walletWarmGate.fail(walletKey);
            throw err;
          }
        },
        err => logger.warn("wallet.warm_failed", { reason, error: describe(err) }),
      );
    };

    const warmTheProfile = (reason: WarmReason) => {
      if (!ownProfileWarmGate.begin(profileKey, reason)) return;
      infra.runJob(
        `profile.warm.${reason}`,
        async () => {
          try {
            await warmOwnProfile({
              userId,
              resolveTier: () => subscriptionService.resolveTier(userId),
              ownAvatar: async () => {
                const row = await infra.userRepo.findById(userId);
                return row ? ownAvatarOf(row) : null;
              },
              cachedFile: getCachedAvatarUri,
              rememberFile: (cacheKey, uri) =>
                void sessionAvatarUriCache.setIn(activeMediaAccount(), cacheKey, uri),
              cacheKeyOf: userAvatarCacheKey,
              download: loadUserAvatarFile,
              log: {
                info: (event, fields) => logger.info(event, fields),
                warn: (event, fields) => logger.warn(event, fields),
              },
            });
            ownProfileWarmGate.finish(profileKey);
          } catch (err) {
            ownProfileWarmGate.fail(profileKey);
            throw err;
          }
        },
        err => logger.warn("profile.warm_failed", { reason, error: describe(err) }),
      );
    };

    const warm = (reason: WarmReason) => {
      warmTheWallet(reason);
      warmTheProfile(reason);
    };
    warm("start");
    const offAppState = subscribeLockAppState(next => {
      if (next === "active") warm("foreground");
    });
    return () => {
      offAppState();
      // The account's stack is going away (or the device stopped serving): the
      // next one starts its own warm.
      walletWarmGate.reset(walletKey);
      ownProfileWarmGate.reset(profileKey);
    };
  }, [userId, ready, infra]);
}

function describe(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}
