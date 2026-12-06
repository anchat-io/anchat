/**
 * An entitlement line with every field the device holds, for specs: a non-store line granting while its period runs. Pass what
 * the case is about.
 */
import type { Subscription } from "@/features/subscription/types";

export function subscriptionLine(over: Partial<Subscription> = {}): Subscription {
  return {
    subscription_id: "sub-1",
    user_id: "me",
    tier: "PREMIUM",
    source: "CRYPTO",
    starts_at: "2026-11-01 00:00:00",
    expires_at: "2026-12-01 00:00:00",
    access_until: "2026-12-08 00:00:00",
    auto_renew: null,
    state: "ACTIVE",
    revoked_at: null,
    revoke_reason: null,
    store_product_id: null,
    store_period: null,
    store_environment: null,
    store_offer: null,
    pending_product_id: null,
    pending_tier: null,
    payment_tx_signature: null,
    payment_token: null,
    payment_amount: null,
    payment_period: null,
    created_at: "2026-11-01T00:00:00.000Z",
    updated_at: "2026-11-01T00:00:00.000Z",
    ...over,
  };
}
