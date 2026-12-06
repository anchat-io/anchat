/**
 * useTierBadgeColors
 *
 * Resolves the paid-tier badge colour (Premium/VIP) for a set of users via the
 * server-authoritative `user.tiers` RPC. A device only
 * ever syncs its OWN subscription row, and the tier
 * of another account is not in its profile either: it is the server's word, for
 * an account the caller is related to, cached for 5 minutes.
 *
 * Returns a Map<userId, colour | null>: `null` for FREE AND for UNKNOWN (an id
 * outside the caller's relation, or a call that failed). They draw the same —
 * no badge — and are NOT the same fact: the map is built from the tiers the
 * server answered, and an absent answer is never turned into FREE on the way.
 * Callers use `existingBadge ?? tierColors.get(userId)`.
 *
 * Re-resolves when the SET of ids changes and when the server announced a change
 * of one of their tiers (`user.tier_changed` -> `users_changed`): a
 * list that stays mounted, as the calls tab does, kept the colour it first drew.
 *
 * Best-effort: an RPC failure leaves every colour null (no badge), never throws.
 */

import { useEffect, useMemo, useState } from "react";
import { subscriptionService } from "@/features/subscription/services/SubscriptionService";
import { useTierRefreshTick } from "@/features/subscription/hooks/useTierRefreshTick";
import { getTierColor } from "@/features/subscription/tier";
import { logger } from "@/infrastructure/logger";

export function useTierBadgeColors(userIds: string[]): Map<string, string | null> {
  const [colors, setColors] = useState<Map<string, string | null>>(new Map());

  // Stable key over the DEDUPED, SORTED id set so the effect re-runs only when
  // the actual set changes, not on every render that rebuilds the array.
  const key = useMemo(() => [...new Set(userIds.filter(Boolean))].sort().join(","), [userIds]);
  // Moves when a tier of one of them may have changed.
  const refresh = useTierRefreshTick(userIds);

  useEffect(() => {
    let alive = true;
    const ids = key ? key.split(",") : [];
    if (ids.length === 0) {
      setColors(new Map());
      return;
    }
    (async () => {
      try {
        const tiers = await subscriptionService.resolveTiersForUsers(
          ids.map(user_id => ({ user_id })),
        );
        if (!alive) return;
        const next = new Map<string, string | null>();
        for (const id of ids) {
          const tier = tiers.get(id);
          next.set(id, tier === undefined ? null : getTierColor(tier));
        }
        // The same colours are no new state: a presence tick of one of these
        // accounts re-asks (answered from the cache) and must not redraw the list.
        setColors(prev => (sameColors(prev, next) ? prev : next));
      } catch (err) {
        // Non-fatal — a badge is a courtesy, the server's TIER_GATE is the gate.
        logger.warn("tier_badges.resolve_failed", {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    })();
    return () => {
      alive = false;
    };
  }, [key, refresh]);

  return colors;
}

function sameColors(a: Map<string, string | null>, b: Map<string, string | null>): boolean {
  if (a.size !== b.size) return false;
  for (const [id, colour] of a) if (!b.has(id) || b.get(id) !== colour) return false;
  return true;
}
