/**
 * An entitlement line: the shape the
 * server's events and snapshot carry and the device's `subscriptions` table
 * (local migration 0198) holds. Pure types and their value sets: the data layer
 * reads a line off the wire against them (`subscriptionLineOf`), and the
 * subscription feature renders them.
 */

/**
 * Where an entitlement line comes from (migrations
 * 0196/0198: PAYMENT became CRYPTO, NFT_LIFETIME was never written and is gone).
 * An NFT tier is not a line: it lives in `users.preferences`.
 */
export const SUBSCRIPTION_SOURCES = [
  "CRYPTO",
  "APPLE",
  "GOOGLE",
  "ADMIN",
  "TRIAL",
  "GIFT",
] as const;
export type SubscriptionSource = (typeof SUBSCRIPTION_SOURCES)[number];

/** A line's state: display only, NEVER access — `access_until` decides that. */
export const LINE_STATES = [
  "ACTIVE",
  "GRACE",
  "BILLING_RETRY",
  "ON_HOLD",
  "PAUSED",
  "CANCELED",
  "EXPIRED",
  "REVOKED",
  "PENDING",
] as const;
export type LineState = (typeof LINE_STATES)[number];

export const REVOKE_REASONS = ["REFUND", "REVOKE", "CHARGEBACK", "ADMIN"] as const;
export const STORE_PERIODS = ["1mo", "6mo", "1yr"] as const;
export const STORE_ENVIRONMENTS = ["Production", "Sandbox", "Test"] as const;
export const STORE_OFFERS = ["TRIAL", "INTRO"] as const;
export const PAID_TIERS = ["PREMIUM", "VIP"] as const;
/** A test tier (the development build's tier switch, `tier_overrides`): any tier, Free included. */
export const TEST_TIERS = ["FREE", "PREMIUM", "VIP"] as const;
export type TestTier = (typeof TEST_TIERS)[number];

/**
 * One entitlement line as the device holds it (local
 * migration 0198): every field the server's events and snapshot carry, each
 * always present (null where it does not apply).
 */
export interface Subscription {
  subscription_id: string;
  user_id: string;
  tier: (typeof PAID_TIERS)[number];
  source: SubscriptionSource;
  starts_at: string;
  expires_at: string | null;
  /** The ONE field that decides access: the line grants while it is null or in the future. */
  access_until: string | null;
  /** 1/0 for a store line, null for every other source. */
  auto_renew: 0 | 1 | null;
  state: LineState;
  revoked_at: string | null;
  revoke_reason: (typeof REVOKE_REASONS)[number] | null;
  store_product_id: string | null;
  store_period: (typeof STORE_PERIODS)[number] | null;
  store_environment: (typeof STORE_ENVIRONMENTS)[number] | null;
  store_offer: (typeof STORE_OFFERS)[number] | null;
  pending_product_id: string | null;
  pending_tier: (typeof PAID_TIERS)[number] | null;
  payment_tx_signature: string | null;
  payment_token: string | null;
  payment_amount: string | null;
  payment_period: string | null;
  created_at: string;
  updated_at: string;
}
