/**
 * The in-app Plans screen's address: every
 * "View plans" / "Manage subscription" / "Renew" button goes here, in every
 * build. What it offers is the build's payment channel's; the route is the same.
 * Pure, so the shape of a link is held by a spec.
 */
import type { PaidTier } from "@/channels/payments";

export const PLANS_ROUTE = "/plans";

export function plansHref(tier?: PaidTier): "/plans" | `/plans?tier=${PaidTier}` {
  return tier ? `${PLANS_ROUTE}?tier=${tier}` : PLANS_ROUTE;
}

/** The tier a link asked for, or null for none or anything else. */
export function parseWantedTier(value: unknown): PaidTier | null {
  return value === "PREMIUM" || value === "VIP" ? value : null;
}
