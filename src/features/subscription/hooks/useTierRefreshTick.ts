/**
 * useTierRefreshTick — a counter that moves when the tier of one of `userIds` may
 * have changed.
 *
 * The tier of another account is the server's word, cached by SubscriptionService.
 * The server announces a change (`user.tier_changed`); its apply handler drops the
 * cached answer and emits `users_changed { userId }`. A hook or screen that lists
 * several accounts and asks once per SET of ids (`resolveTiersForUsers`) would
 * never ask again for the same set: put this tick in the dependencies of that
 * effect and it asks again, getting the server's answer — the cache entry is gone.
 *
 * A payload-less `users_changed` is the flush of a coalesced catch-up pass: the
 * payloads are dropped on purpose, and it means "any of them may have changed",
 * the same reading `useSubscription` gives it. Re-asking costs nothing while the
 * cache holds an answer.
 *
 * It also moves when the device starts to act for its account (`DEVICE_ACTING`): a
 * read asked before that was answered "not yet" for every other account, and nothing
 * else would ask it again. And when the connection comes back: a read that failed while
 * it was down is asked again.
 */

import { useEffect, useMemo, useState } from "react";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { DEVICE_ACTING } from "@/infrastructure/sync/deviceMembership";
import { onConnectionRestored } from "@/shared/connectionRestored";
import { subscriptionService } from "@/features/subscription/services/SubscriptionService";

export function useTierRefreshTick(userIds: readonly (string | undefined)[]): number {
  const infra = useInfra();
  const [tick, setTick] = useState(0);
  // The set, as a key: a new array of the same people is no new question.
  const key = useMemo(
    () => [...new Set(userIds.filter((id): id is string => !!id))].sort().join(","),
    [userIds],
  );

  useEffect(() => {
    if (!infra || key === "") return;
    const ids = new Set(key.split(","));
    const offUsers = infra.emitter.on("users_changed", (payload?: { userId?: string }) => {
      if (!payload?.userId || ids.has(payload.userId)) setTick(t => t + 1);
    });
    // MUTATION: not heard — a list asked before the device acted keeps every badge hidden.
    const offActing = infra.emitter.on(DEVICE_ACTING, () => setTick(t => t + 1));
    // MUTATION: not heard — a list whose read failed offline keeps its badges hidden.
    const offRestored = onConnectionRestored(infra.rpc, () => {
      subscriptionService.forgetFailedReads();
      setTick(t => t + 1);
    });
    return () => {
      offUsers?.();
      offActing?.();
      offRestored();
    };
  }, [infra, key]);

  return tick;
}
