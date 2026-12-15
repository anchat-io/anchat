/**
 * useSubscription — returns the current tier + subscription row for a user.
 *
 * Subscribes to the realtime PubSub topic so tier upgrades reflect instantly
 * once the Orama subscription-handler writes a new row to the shared cluster.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { subscriptionService } from "@/features/subscription/services/SubscriptionService";
import {
  daysUntilAccessEnds as deriveDaysUntilAccessEnds,
  daysUntilExpiry as deriveDaysUntilExpiry,
  getSubscriptionState,
} from "@/features/subscription/tier";
import { cancelLocalExpiryReminders } from "@/features/subscription/scheduling/expiryReminders";
import type { Subscription, SubscriptionState, Tier } from "@/features/subscription/types";
import { DEVICE_ACTING } from "@/infrastructure/sync/deviceMembership";
import { onConnectionRestored } from "@/shared/connectionRestored";

export interface UseSubscriptionReturn {
  tier: Tier;
  subscription: Subscription | null;
  state: SubscriptionState;
  daysUntilExpiry: number | null;
  /** Days until the line stops granting (`access_until`): the end of a grace. */
  daysUntilAccessEnds: number | null;
  loading: boolean;
  /**
   * Whether `tier` is known for this user — resolved, or seeded from the warm
   * cache. Until then `tier` reads "FREE" as a placeholder, and a gate that
   * decides on it must treat it as unknown, not as Free. A read the server could say
   * nothing about (the device not acting yet, a contact never asked, a failed read)
   * keeps the last stated tier, known.
   */
  tierKnown: boolean;
  error: Error | null;
  refresh: () => Promise<void>;
}

export function useSubscription(userId?: string): UseSubscriptionReturn {
  // The account's infra, or null while there is none (before it is built, once
  // it is torn down). Read with `useInfra()` so a hook that mounts BEFORE the
  // infra exists wakes when it arrives: the old `try { getLocalFirstInfra() }
  // catch { return }` in the effect below ran once, found nothing, and — its
  // deps being `[userId, load]` — never ran again, so the listeners were never
  // registered and this hook (and every screen's tier, banner and plan card
  // built on it) held its first answer until a new login.
  const infra = useInfra();
  // Seed from the warm tier cache so an already-resolved user (e.g. one whose
  // badge was shown in the chat we came from) paints the right tier on the
  // FIRST frame — no FREE→PREMIUM/VIP flash (the gold avatar ring). The async
  // load + realtime PubSub below still refresh it, so a stale seed self-heals.
  const [tier, setTier] = useState<Tier>(
    () => (userId && subscriptionService.peekTier(userId)) || "FREE",
  );
  // Which user `tier` is known for: seeded when the cache had it, set when a
  // resolve lands. Compared with `userId`, so a switch of user is unknown again.
  const [knownFor, setKnownFor] = useState<string | null>(() =>
    userId && subscriptionService.peekTier(userId) ? userId : null,
  );
  const [subscription, setSubscription] = useState<Subscription | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const isMountedRef = useRef(true);
  const unsubscribeRef = useRef<(() => void) | null>(null);
  /**
   * The userId we've already resolved a tier for. `loading` means "the INITIAL
   * resolve for this user is in flight" — true only before we've ever resolved.
   * Background reloads (the `users_changed` emitter below fires on ANY user-row
   * change — presence, avatars, profiles) MUST NOT toggle `loading`: consumers
   * gate optimistically on it (WalletScreen's locked-CTA + balance fetch,
   * MemberManagementModal's promote affordance), so a per-reload true→false flip
   * would flip those gates and visibly flicker the screen. After the first
   * resolve the tier updates in place when a new result lands; `loading` stays
   * false.
   */
  const resolvedForUserRef = useRef<string | null>(null);

  /**
   * Which resolve is the latest one asked for. A resolve is asynchronous, so an
   * older one can settle after a newer one: a first load that began before a
   * tier change landed, answering last, would put the old tier back over the new
   * one. Only the latest asked-for answer is applied.
   */
  const latestResolveRef = useRef(0);

  const resolve = useCallback(
    async (fresh: boolean) => {
      if (!userId) {
        // Whatever was in flight is for a user that is no longer asked about, and
        // it will not clear `loading` now that it is superseded.
        latestResolveRef.current++;
        setLoading(false);
        setTier("FREE");
        setSubscription(null);
        resolvedForUserRef.current = null;
        return;
      }
      // No infra, nothing to read the tier from: `tierKnown` stays what it was
      // and this runs again when the infra arrives (it is in `resolve`'s deps).
      if (!infra) return;
      const mine = ++latestResolveRef.current;
      const isInitialResolve = resolvedForUserRef.current !== userId;
      try {
        if (isInitialResolve) setLoading(true);
        setError(null);
        const result = await subscriptionService.resolveTier(userId, { fresh });
        if (!isMountedRef.current || mine !== latestResolveRef.current) return;
        if (result.known) {
          setTier(result.tier);
          setKnownFor(userId);
        } else {
          // Nobody answered. When the server could say nothing this time (the device not acting
          // yet, a contact never asked, a failed read: `notYet`) the last stated word stands when
          // there is one; when it answered without a tier (left out, no open door) the tier is
          // unknown — the FREE placeholder with `tierKnown` false, never a stated FREE.
          // MUTATION: the placeholder applied as an answer — a paid contact's badge is taken
          // down by a read that could not be made.
          // MUTATION: the last word kept for every unknown — a lapsed contact keeps the seal.
          const last = result.notYet ? subscriptionService.peekTier(userId) : undefined;
          if (last !== undefined) {
            setTier(last);
            setKnownFor(userId);
          } else {
            setTier("FREE");
            setKnownFor(null);
          }
        }
        setSubscription(result.subscription);
        resolvedForUserRef.current = userId;

        // Expiry reminders + activation/renewal notifications are all sent
        // SERVER-SIDE now (subscription-expiry-reminders cron + the function
        // that records the payment), deduped so each fires exactly once and never re-fires
        // on a client re-import. This hook is a pure read; it only
        // clears any stale reminders an older app version armed locally, once.
        void cancelLocalExpiryReminders();
      } catch (err) {
        if (isMountedRef.current && mine === latestResolveRef.current) setError(err as Error);
      } finally {
        if (isInitialResolve && isMountedRef.current && mine === latestResolveRef.current) {
          setLoading(false);
        }
      }
    },
    [userId, infra],
  );

  // Mount, user switch, infra built or replaced: the plain read connection.
  const load = useCallback(() => resolve(false), [resolve]);

  useEffect(() => {
    isMountedRef.current = true;
    void load();
    return () => {
      isMountedRef.current = false;
    };
  }, [load]);

  useEffect(() => {
    if (!userId || !infra) return;
    // Tier is derived from TWO sources, so this listens for both.
    //
    // `users.preferences.nft_collection_type` — the server's `nft-reconcile`
    // (asked at boot, on a change of the sign-in wallet's NFT set and after an
    // own NFT send) writes it, and its `preferences.updated` lands by sync,
    // which emits `users_changed`.
    //
    // Active subscription ROWS — the sync apply handler for
    // `subscription.created` emits `subscription_changed`. This hook used to
    // miss it: an earlier comment here recorded that "the old
    // `subscriptions_changed:${userId}` topic was dead — nothing emitted it",
    // which was true of that NAME and hid the one that is actually emitted
    // (`subscription_changed`, singular, unsuffixed — see
    // applyHandlers/account.ts). The consequence was that no subscription
    // expiring OR renewing reached the app mid-session: every gate, badge and
    // banner kept the tier it had resolved at mount until a cold start. Only
    // useDeviceAccountTierSync was listening, so the account-picker badge
    // self-corrected while the app around it did not.
    //
    // The reload is a FRESH read: it is woken by a write and exists to see it.
    const reloadIfMine = (payload?: { userId?: string }) => {
      if (!payload?.userId || payload.userId === userId) void resolve(true);
    };
    const offUsers = infra.emitter.on("users_changed", reloadIfMine);
    const offSubscription = infra.emitter.on("subscription_changed", reloadIfMine);
    // The device starts to act for its account: another account's tier, answered "not yet"
    // before that, can be asked now. A plain read: nothing was written.
    // MUTATION: not heard — after a cold start every contact's badge stays hidden until some
    // later sync happens to touch a user row.
    const offActing = infra.emitter.on(DEVICE_ACTING, () => void resolve(false));
    // The connection comes back: a read that failed while it was down is asked again.
    // MUTATION: not heard — a badge hidden by a failed read stays hidden until a later sync.
    const offRestored = onConnectionRestored(infra.rpc, () => {
      subscriptionService.forgetFailedReads();
      void resolve(false);
    });
    return () => {
      offUsers?.();
      offSubscription?.();
      offActing?.();
      offRestored();
    };
  }, [userId, infra, resolve]);

  const state = getSubscriptionState(subscription);
  const daysUntilExpiry = deriveDaysUntilExpiry(subscription);
  const daysUntilAccessEnds = deriveDaysUntilAccessEnds(subscription);

  // The non-FREE → FREE reset used to live here. It has moved to
  // useTierLapseReset, mounted ONCE for the authenticated user: this hook is
  // instantiated with OTHER users' ids (a chat row, a member row, a pinned orb),
  // so a reset carried inside it was aimed at whoever that instance was about.
  // It also wrote raw SQL with no outbox, so the server never learned. See that
  // hook's header for the whole story.

  const tierKnown = !!userId && knownFor === userId;
  return {
    tier,
    subscription,
    state,
    daysUntilExpiry,
    daysUntilAccessEnds,
    loading,
    tierKnown,
    error,
    refresh: load,
  };
}
