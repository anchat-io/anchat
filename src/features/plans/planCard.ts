/**
 * What the Plans screen's card says about the plan the account holds: the tier and its time, never where it came from
 * beyond the store a store line belongs to. No NFT, no crypto, no checkout:
 * a plan granted any other way reads as the plain plan. Pure.
 */
import { formatExpiryDate } from "@/features/subscription/tier";
import type { Subscription, SubscriptionState, Tier } from "@/features/subscription/types";

export interface PlanCard {
  title: string;
  status: string;
}

/**
 * `storeStatus` is the channel's own sentence for a store line (renews,
 * cancelled, payment problem), or null when the line is not a store's.
 */
export function planCard(
  tier: Tier,
  sub: Subscription | null,
  state: SubscriptionState,
  storeStatus: string | null,
): PlanCard {
  if (tier === "FREE") {
    return {
      title: "Free",
      status:
        "Premium and VIP unlock more: bigger groups, more storage and privacy features. Subscriptions are our only revenue: no data selling, no ads.",
    };
  }
  const title = tier === "VIP" ? "VIP" : "Premium";
  if (storeStatus) return { title, status: storeStatus };
  const ends = formatExpiryDate(sub?.expires_at);
  if (!ends) return { title, status: `Your ${title} plan has no end date.` };
  if (state === "GRACE") {
    return { title, status: `Ended on ${ends}. You keep your benefits for a few more days.` };
  }
  // The namespace's trial (the APK's): said as a trial, so its end
  // is not read as a plan that renews.
  if (sub?.source === "TRIAL") return { title, status: `Free trial until ${ends}.` };
  return { title, status: `Active until ${ends}.` };
}
