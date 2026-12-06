/**
 * The one writer of a `subscriptions` row (an entitlement line) as the server
 * holds it, and the one reader of a line off the wire.
 *
 * Four paths deliver a line: the live `subscription.created` (a payment, a
 * trial, a gift), the live `subscription.updated` (a store line created or
 * changed), the live `subscription.switched` (the development tier
 * switch, every row its commit wrote), and the snapshot (`sync.backfill`). Each
 * carries the same fields (`oh.SubscriptionLineJSON` /
 * `oh.SubscriptionLineColumns`), so they share `subscriptionLineOf` and this one
 * statement and no second copy of either exists (tests/specs/tier-switch.test.ts
 * holds that).
 *
 * A line missing a field, or with a value outside its set, is the server's bug:
 * it is said (thrown), never filled in with a guess.
 *
 * Monotonic on `server_seq`: an older delivery of a row never puts back what a
 * later one changed — a replayed `subscription.created` must not reopen a row a
 * later switch ended. A row or a delivery with no seq is taken as it comes (the
 * snapshot carries the server's column, which no writer stamps today).
 */

import type { Tx } from "@/infrastructure/db";
import {
  LINE_STATES,
  PAID_TIERS,
  REVOKE_REASONS,
  STORE_ENVIRONMENTS,
  STORE_OFFERS,
  STORE_PERIODS,
  SUBSCRIPTION_SOURCES,
  type Subscription,
} from "@/domain/subscription/line";

export type SubscriptionRowInput = Subscription & { server_seq: number | null };

/**
 * A line as an event or the snapshot carries it, checked field by field.
 * `where` names the delivery in the error (e.g. "subscription.updated").
 */
export function subscriptionLineOf(
  raw: unknown,
  where: string,
  serverSeq: number | null,
): SubscriptionRowInput {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${where}: a line that is not an object`);
  }
  const row = raw as Record<string, unknown>;
  const text = (name: string): string => {
    const v = row[name];
    if (typeof v !== "string" || v === "") throw new Error(`${where}: a line without ${name}`);
    return v;
  };
  const nullableText = (name: string): string | null => {
    if (!(name in row)) throw new Error(`${where}: a line without ${name}`);
    const v = row[name];
    if (v === null) return null;
    if (typeof v !== "string") throw new Error(`${where}: ${name} is not a string`);
    return v;
  };
  const oneOf = <T extends string>(name: string, set: readonly T[]): T => {
    const v = text(name);
    if (!(set as readonly string[]).includes(v))
      throw new Error(`${where}: ${name} ${v} is not known`);
    return v as T;
  };
  const nullableOneOf = <T extends string>(name: string, set: readonly T[]): T | null => {
    const v = nullableText(name);
    if (v === null) return null;
    if (!(set as readonly string[]).includes(v))
      throw new Error(`${where}: ${name} ${v} is not known`);
    return v as T;
  };
  if (!("auto_renew" in row)) throw new Error(`${where}: a line without auto_renew`);
  const autoRenew = row.auto_renew;
  if (autoRenew !== null && autoRenew !== 0 && autoRenew !== 1) {
    throw new Error(`${where}: auto_renew is not 0, 1 or null`);
  }
  return {
    subscription_id: text("subscription_id"),
    user_id: text("user_id"),
    tier: oneOf("tier", PAID_TIERS),
    source: oneOf("source", SUBSCRIPTION_SOURCES),
    starts_at: text("starts_at"),
    expires_at: nullableText("expires_at"),
    access_until: nullableText("access_until"),
    auto_renew: autoRenew,
    state: oneOf("state", LINE_STATES),
    revoked_at: nullableText("revoked_at"),
    revoke_reason: nullableOneOf("revoke_reason", REVOKE_REASONS),
    store_product_id: nullableText("store_product_id"),
    store_period: nullableOneOf("store_period", STORE_PERIODS),
    store_environment: nullableOneOf("store_environment", STORE_ENVIRONMENTS),
    store_offer: nullableOneOf("store_offer", STORE_OFFERS),
    pending_product_id: nullableText("pending_product_id"),
    pending_tier: nullableOneOf("pending_tier", PAID_TIERS),
    payment_tx_signature: nullableText("payment_tx_signature"),
    payment_token: nullableText("payment_token"),
    payment_amount: nullableText("payment_amount"),
    payment_period: nullableText("payment_period"),
    created_at: text("created_at"),
    updated_at: text("updated_at"),
    server_seq: serverSeq,
  };
}

export async function upsertSubscriptionRow(tx: Tx, row: SubscriptionRowInput): Promise<void> {
  await tx.execute(
    `INSERT INTO subscriptions
      (subscription_id, user_id, tier, source, starts_at, expires_at, access_until,
       auto_renew, state, revoked_at, revoke_reason, store_product_id, store_period,
       store_environment, store_offer, pending_product_id, pending_tier,
       payment_tx_signature, payment_token, payment_amount, payment_period,
       created_at, updated_at, server_seq)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(subscription_id) DO UPDATE SET
       tier = excluded.tier,
       source = excluded.source,
       starts_at = excluded.starts_at,
       expires_at = excluded.expires_at,
       access_until = excluded.access_until,
       auto_renew = excluded.auto_renew,
       state = excluded.state,
       revoked_at = excluded.revoked_at,
       revoke_reason = excluded.revoke_reason,
       store_product_id = excluded.store_product_id,
       store_period = excluded.store_period,
       store_environment = excluded.store_environment,
       store_offer = excluded.store_offer,
       pending_product_id = excluded.pending_product_id,
       pending_tier = excluded.pending_tier,
       payment_tx_signature = excluded.payment_tx_signature,
       payment_token = excluded.payment_token,
       payment_amount = excluded.payment_amount,
       payment_period = excluded.payment_period,
       updated_at = excluded.updated_at,
       server_seq = excluded.server_seq
     WHERE excluded.server_seq IS NULL
        OR subscriptions.server_seq IS NULL
        OR excluded.server_seq > subscriptions.server_seq`,
    [
      row.subscription_id,
      row.user_id,
      row.tier,
      row.source,
      row.starts_at,
      row.expires_at,
      row.access_until,
      row.auto_renew,
      row.state,
      row.revoked_at,
      row.revoke_reason,
      row.store_product_id,
      row.store_period,
      row.store_environment,
      row.store_offer,
      row.pending_product_id,
      row.pending_tier,
      row.payment_tx_signature,
      row.payment_token,
      row.payment_amount,
      row.payment_period,
      row.created_at,
      row.updated_at,
      row.server_seq,
    ],
  );
}
