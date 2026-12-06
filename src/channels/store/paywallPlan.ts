/**
 * What the store Plans screen offers for each plan, given the line the account
 * holds. Pure.
 *
 * - The plan the account holds from THIS store is "current", not for sale again.
 *   Every other plan of this store is for sale: the store applies an upgrade, a
 *   crossgrade or a downgrade to the same subscription.
 * - A renewing line from the OTHER store covers its tier and every lower one: those
 *   plans are not offered (App Store 3.1.2(b), no inadvertent double subscription;
 *   the server refuses them `ALREADY_ENTITLED` too). A higher tier is.
 * - Any other line (a gift, a trial, a grant, the APK's purchases) blocks nothing.
 */
import type { Subscription } from "@/features/subscription/types";
import type { PaidTier } from "../types";
import type { PricedPlan } from "./driver";
import { serverProductId, type StoreKind } from "./products";

export type PlanOffer =
  | { kind: "buy"; priced: PricedPlan }
  | { kind: "current"; priced: PricedPlan }
  | { kind: "held_elsewhere"; priced: PricedPlan; store: StoreKind };

const RANK: Record<PaidTier, number> = { PREMIUM: 1, VIP: 2 };

function lineStore(line: Subscription): StoreKind | null {
  if (line.source === "APPLE") return "apple";
  if (line.source === "GOOGLE") return "google";
  return null;
}

/** Whether the line grants now: the one rule of the client contract. */
export function lineGrants(line: Subscription, nowMs: number): boolean {
  if (line.access_until === null) return true;
  const ms = Date.parse(`${line.access_until.replace(" ", "T")}Z`);
  if (!Number.isFinite(ms)) {
    throw new Error(`[paywall] line ${line.subscription_id} has an unreadable access_until`);
  }
  return ms > nowMs;
}

export function planOffers(
  store: StoreKind,
  bundleId: string,
  plans: PricedPlan[],
  line: Subscription | null,
  nowMs: number,
): PlanOffer[] {
  const held = line && lineGrants(line, nowMs) ? line : null;
  const heldStore = held ? lineStore(held) : null;
  return plans.map(priced => {
    if (held && heldStore === store) {
      const id = serverProductId(store, bundleId, priced.plan, priced.googleBasePlanId);
      if (held.store_product_id === id) return { kind: "current", priced };
    }
    if (
      held &&
      heldStore &&
      heldStore !== store &&
      held.auto_renew === 1 &&
      RANK[priced.plan.tier] <= RANK[held.tier]
    ) {
      return { kind: "held_elsewhere", priced, store: heldStore };
    }
    return { kind: "buy", priced };
  });
}

/** Whether "Manage subscription" applies: the account holds a line of this store. */
export function holdsLineOf(store: StoreKind, line: Subscription | null): boolean {
  return line !== null && lineStore(line) === store;
}
