/**
 * The six store products and how each store names them. Pure.
 *
 * - Apple: one auto-renewable subscription per plan, `<bundle id>.<tier>.<period>`
 *   (`com.example.anchat.dev.premium.1m`). The bundle id is the running app's, so the
 *   development app and the store app each name their own record's products.
 * - Google: two subscriptions (`premium`, `vip`), each with three base plans
 *   (`p1m`, `p6m`, `p1y`). The server names a plan `premium:p1m`; Billing buys the
 *   subscription with the base plan's offer token. Premium 6 months is `p6m-v2`
 *   on the production app: its `premium/p6m` was activated with a monthly billing period
 *   by mistake, and Play never changes an activated plan's period nor reuses a
 *   base plan id, so it is deactivated for ever. the development app still
 *   sells `premium/p6m`. The app never branches on which app it is: it asks Play
 *   for both, buys the one Play lists (Play lists active base plans only) and
 *   names it as listed (`premium:p6m-v2` / `premium:p6m`); the server takes both,
 *   and `vip:p6m-v2` neither side does.
 *
 * The server refuses any other id (`VALIDATION_FAILED unknown_product`); this
 * table and the server's are written from the same contract.
 */
import type { PaidTier } from "../types";

export type StoreKind = "apple" | "google";
export type PlanPeriod = "1m" | "6m" | "1y";

export interface StorePlan {
  tier: PaidTier;
  period: PlanPeriod;
}

/** In the order the Plans screen lists them. */
export const PLAN_PERIODS: readonly PlanPeriod[] = ["1m", "6m", "1y"];
export const PLAN_TIERS: readonly PaidTier[] = ["PREMIUM", "VIP"];

export const STORE_PLANS: readonly StorePlan[] = PLAN_TIERS.flatMap(tier =>
  PLAN_PERIODS.map(period => ({ tier, period })),
);

/** Google's free-trial offer on Premium 1 month. */
export const GOOGLE_TRIAL_OFFER_ID = "trial-1w";

const tierKey = (tier: PaidTier) => (tier === "VIP" ? "vip" : "premium");
const basePlanId = (period: PlanPeriod) => `p${period}`;

/** Apple's product id for `plan` in the app `bundleId`. */
export function appleProductId(bundleId: string, plan: StorePlan): string {
  return `${bundleId}.${tierKey(plan.tier)}.${plan.period}`;
}

/** Google's subscription (product) id: one per tier. */
export function googleSubscriptionId(tier: PaidTier): string {
  return tierKey(tier);
}

/**
 * Google's base plan ids for `plan`, the preferred first: `p<period>`, the same
 * under both subscriptions, except Premium 6 months, `p6m-v2` (the production app) or
 * `p6m` (the development app). Whichever Play lists is the one sold; were both ever
 * listed, `p6m-v2` is bought.
 */
export function googleBasePlanIds(plan: StorePlan): readonly string[] {
  if (plan.tier === "PREMIUM" && plan.period === "6m") return ["p6m-v2", "p6m"];
  return [basePlanId(plan.period)];
}

/**
 * The id `store.begin` names the plan by. Google: under the
 * base plan Play listed it with (`PricedPlan.googleBasePlanId`), else the
 * preferred one.
 */
export function serverProductId(
  store: StoreKind,
  bundleId: string,
  plan: StorePlan,
  googleBasePlanId?: string,
): string {
  if (store === "apple") return appleProductId(bundleId, plan);
  return `${googleSubscriptionId(plan.tier)}:${googleBasePlanId ?? googleBasePlanIds(plan)[0]}`;
}

/**
 * The plan a line's `store_product_id` names, or null for an id that is not one
 * of the six (a line of another app's record, which the server refuses).
 */
export function planOfServerProductId(
  store: StoreKind,
  bundleId: string,
  productId: string,
): StorePlan | null {
  return (
    STORE_PLANS.find(p =>
      store === "apple"
        ? serverProductId(store, bundleId, p) === productId
        : googleBasePlanIds(p).some(id => serverProductId(store, bundleId, p, id) === productId),
    ) ?? null
  );
}

/** The ids `fetchProducts` asks the store for. */
export function storeQueryIds(store: StoreKind, bundleId: string): string[] {
  if (store === "apple") return STORE_PLANS.map(p => appleProductId(bundleId, p));
  return PLAN_TIERS.map(googleSubscriptionId);
}

/**
 * The tier a purchase the store reported is for, or null for a product that is
 * not one of ours. Apple reports the plan's product (`<bundle id>.<tier>.<period>`);
 * Google the subscription, one per tier (`premium`), or the server's `premium:p1m`.
 */
export function tierOfStoreProductId(
  store: StoreKind,
  bundleId: string,
  productId: string,
): PaidTier | null {
  if (store === "google") {
    const tier = PLAN_TIERS.find(t => googleSubscriptionId(t) === productId);
    if (tier) return tier;
  }
  return planOfServerProductId(store, bundleId, productId)?.tier ?? null;
}
