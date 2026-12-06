/**
 * An account's tier read inside a transaction: the same rows and the same rule as
 * `SubscriptionService.resolveTier` — the users row's NFT collection and the highest granting
 * entitlement line (`access_until` NULL or ahead, `oh.SubscriptionGrantsSQL`), unless the
 * account's test tier holds (`TIER_OVERRIDE_SQL`, devnet only) — read through
 * `tx`, because the contact rule is judged inside the deposit pipeline's transaction, where the
 * write lane never answers a bare read.
 *
 * ABSENT IS NOT FREE: no users row is `null` (the tier is not known on this device), never
 * "FREE". `resolveTier` answers FREE there for its screens; a rule that refuses on the tier must
 * tell the two apart.
 */
import type { User } from "@/db/types";
import type { Tx } from "@/infrastructure/db";
import { getUserTier } from "./tier";
import type { Subscription, Tier } from "./types";

/** The users row a tier is read from. */
export const TIER_USER_SQL = `SELECT user_id, preferences FROM users WHERE user_id = ? LIMIT 1`;

/** The account's granting line of the highest tier. */
export const GRANTING_LINE_SQL = `SELECT * FROM subscriptions
       WHERE user_id = ?
         AND (access_until IS NULL OR access_until > datetime('now'))
       ORDER BY CASE tier WHEN 'VIP' THEN 2 WHEN 'PREMIUM' THEN 1 ELSE 0 END DESC,
                (access_until IS NULL) DESC, access_until DESC LIMIT 1`;

/**
 * The account's test tier that holds now (`tier_overrides`, migration 0311; the
 * development build's tier switch, devnet only — oh.TierOverrideHoldsSQL): it names
 * a tier and a PREMIUM or VIP one has not ended. Args: the user, now (ISO; both
 * sides through datetime(), the server writes `until` in SQLite's form). No row:
 * no test tier, and the tier is the line's and the NFT's.
 */
export const TIER_OVERRIDE_SQL = `SELECT tier FROM tier_overrides
       WHERE user_id = ? AND tier IS NOT NULL
         AND (until IS NULL OR datetime(until) > datetime(?))`;

/** `userId`'s test tier as this device holds it, read through `tx`. */
export async function testTierOf(
  tx: Pick<Tx, "get">,
  userId: string,
  now: number = Date.now(),
): Promise<Tier | null> {
  const row = await tx.get<{ tier: Tier }>(TIER_OVERRIDE_SQL, [
    userId,
    new Date(now).toISOString(),
  ]);
  return row?.tier ?? null;
}

/** `userId`'s tier as this device holds it, read through `tx`; null when it holds no users row. */
export async function tierWithin(tx: Tx, userId: string): Promise<Tier | null> {
  const user = await tx.get<Pick<User, "user_id" | "preferences">>(TIER_USER_SQL, [userId]);
  if (!user) return null;
  const line = await tx.get<Subscription>(GRANTING_LINE_SQL, [userId]);
  return getUserTier(user, line ?? null, await testTierOf(tx, userId));
}
