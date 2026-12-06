/**
 * Tier resolution helpers
 *
 * Single source of truth for "what tier is this user?". Replaces the duplicated
 * `getVerifiedBadgeColor` previously found in ChatListItem and MemberItem.
 */

import type { User } from "@/db/types";
import { NFT_COLLECTION_TIER, TIER_COLORS } from "./constants";
import type { Subscription, SubscriptionState, Tier } from "./types";

const DAY_MS = 86_400_000;

/**
 * How long the chain read that proved an NFT grant counts: 8 days
 * (`oh.NftVerifiedForMs`, serverless/oramahost/nftgrant.go; held equal by
 * tests/specs/nft-tier-freshness.test.ts). The server proves every holder again
 * daily (`nft-tier-sweep`) and sends the owner the new proof time with its
 * preferences (`preferences.updated`).
 */
export const NFT_VERIFIED_FOR_MS = 8 * DAY_MS;

/**
 * The NFT grant in `users.preferences` that counts at `now`: its code
 * (`nft_collection_type`, written by the server alone) while the chain read that
 * proved it (`nft_verified_at`, unix ms) is younger than NFT_VERIFIED_FOR_MS;
 * null otherwise (no grant, no proof time, or one that ran out). The device's
 * mirror of `oh.NftTierAt`, the one rule.
 */
export function getNftCollectionType(
  user: Pick<User, "preferences">,
  now: number = Date.now(),
): "100" | "700" | null {
  if (!user.preferences) return null;
  let prefs: { nft_collection_type?: unknown; nft_verified_at?: unknown } | null;
  try {
    prefs = typeof user.preferences === "string" ? JSON.parse(user.preferences) : user.preferences;
  } catch {
    // A blob that is not JSON holds no grant (the server writes it with json.Marshal).
    return null;
  }
  const type = prefs?.nft_collection_type;
  const verifiedAt = prefs?.nft_verified_at;
  if (type !== "100" && type !== "700") return null;
  if (typeof verifiedAt !== "number" || !Number.isInteger(verifiedAt) || verifiedAt <= 0)
    return null;
  if (now - verifiedAt >= NFT_VERIFIED_FOR_MS) return null;
  return type;
}

const TIER_RANK: Record<Tier, number> = { FREE: 0, PREMIUM: 1, VIP: 2 };

/**
 * Derive tier from user data + optional granting line + the account's test tier.
 *
 * The tier is the highest of the account's granting lines, and an NFT
 * collection counts as one more line in that max: an
 * NFT Premium holder who buys VIP is VIP. The caller passes the line that grants
 * (`access_until` NULL or in the future) or nothing; FREE when neither grants.
 *
 * A TEST TIER that holds (`testTier`, the development build's tier switch on
 * devnet only: `tier_overrides`, read by `TIER_OVERRIDE_SQL`) IS the tier, lower
 * than the line or the NFT included. Every caller says which it
 * holds, null for none: it is never left out by accident.
 */
export function getUserTier(
  user: Pick<User, "preferences">,
  grantingLine: Subscription | null,
  testTier: Tier | null,
): Tier {
  if (testTier !== null) return testTier;
  const nft = getNftCollectionType(user);
  const nftTier: Tier = nft ? NFT_COLLECTION_TIER[nft] : "FREE";
  const lineTier: Tier = grantingLine ? grantingLine.tier : "FREE";
  return TIER_RANK[lineTier] > TIER_RANK[nftTier] ? lineTier : nftTier;
}

/** Tier badge color, or `null` for Free (= no badge rendered). */
export function getTierColor(tier: Tier): string | null {
  return TIER_COLORS[tier];
}

/**
 * The lifecycle of a line, from its two dates. Access is
 * `access_until`'s alone; `expires_at` only says whether the paid period is over:
 *
 *   EXPIRED — `access_until` has passed: the line grants nothing (a lapse, a
 *             refund, a store hold)
 *   ACTIVE  — it grants, and its period runs (`expires_at` NULL or ahead)
 *   GRACE   — it grants past the end of its period (`expires_at <= now <
 *             access_until`): a crypto line's renewal grace, a store's billing grace
 */
export function getSubscriptionState(sub: Subscription | null | undefined): SubscriptionState {
  if (!sub) return "EXPIRED";
  const now = Date.now();
  if (sub.access_until !== null && now >= parseLineDateMs(sub.access_until, "access_until", sub)) {
    return "EXPIRED";
  }
  if (sub.expires_at === null || now < parseLineDateMs(sub.expires_at, "expires_at", sub)) {
    return "ACTIVE";
  }
  return "GRACE";
}

/**
 * Days until the line stops granting (`access_until`), rounded up. Negative once
 * it has. `null` for a line that never ends, or no line.
 */
export function daysUntilAccessEnds(sub: Subscription | null | undefined): number | null {
  if (!sub || sub.access_until === null) return null;
  return Math.ceil((parseLineDateMs(sub.access_until, "access_until", sub) - Date.now()) / DAY_MS);
}

/** A line's date as epoch ms; a date that does not parse is the writer's bug, said. */
function parseLineDateMs(value: string, field: string, sub: Subscription): number {
  const ms = parseExpiryMs(value);
  if (Number.isNaN(ms)) {
    throw new Error(`[subscription] line ${sub.subscription_id} has an unreadable ${field}`);
  }
  return ms;
}

/**
 * Days until `expires_at`, rounded up. Negative for expired. Returns `null` for
 * lifetime or missing rows.
 */
export function daysUntilExpiry(sub: Subscription | null | undefined): number | null {
  if (!sub || sub.expires_at === null) return null;
  const expiresMs = parseExpiryMs(sub.expires_at);
  if (Number.isNaN(expiresMs)) return null;
  const diffMs = expiresMs - Date.now();
  return Math.ceil(diffMs / DAY_MS);
}

/**
 * Parse a subscription `expires_at` to epoch ms. The local DB stores the server's
 * SQLite `datetime()` output — "YYYY-MM-DD HH:MM:SS" in UTC, NOT an ISO string —
 * which `new Date()` parses unreliably: Invalid Date on Hermes, and as LOCAL time
 * on V8 (wrong, since it's UTC). Normalize to ISO-UTC first so it's correct and
 * platform-stable. Already-ISO strings (with `T`/offset) pass through unchanged.
 */
function parseExpiryMs(expiresAt: string): number {
  let iso = expiresAt.trim();
  if (!iso.includes("T")) iso = iso.replace(" ", "T");
  if (!/(Z|[+-]\d\d:?\d\d)$/i.test(iso)) iso += "Z"; // naive timestamp → assume UTC
  return new Date(iso).getTime();
}

/** Format `expires_at` as a short human date (e.g. "Jul 29, 2026") in local time. */
export function formatExpiryDate(expiresAt: string | null | undefined): string | null {
  if (!expiresAt) return null;
  const ms = parseExpiryMs(expiresAt);
  if (Number.isNaN(ms)) return null;
  return new Date(ms).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}
