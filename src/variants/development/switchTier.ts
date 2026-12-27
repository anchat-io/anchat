/**
 * Set this account's TEST TIER (the development build only).
 *
 * Queues `subscription.tier-switch` for serverless/subscription-tier-switch,
 * which exists on the development namespace alone
 * (serverless/development-only.json) and is never deployed to any other namespace.
 * The server sets the account's `tier_overrides` row: FREE until cleared, PREMIUM
 * or VIP for the days asked — the tier, whatever the entitlement lines (an App
 * Store line included) and the NFT say — or CLEAR, the tier of the lines and the
 * NFT again. No line is written or ended. The row reaches this device as
 * `subscription.test_tier` (applyHandlers/account.ts) — nothing is written here
 * but the outbox row, in one transaction.
 */

import type { LocalDb } from "@/infrastructure/db";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { generateUUID } from "@/shared/uuid";

export const TIER_SWITCH_OP = "subscription.tier-switch";

/** The longest a switch grants (the function's own bound). */
export const TIER_SWITCH_MAX_DAYS = 30;

/** A test tier, or CLEAR: no test tier. */
export type SwitchableTier = "FREE" | "PREMIUM" | "VIP" | "CLEAR";

interface SwitchTierInput {
  userId: string;
  tier: SwitchableTier;
  /** 1..TIER_SWITCH_MAX_DAYS for PREMIUM and VIP; none for FREE and CLEAR. */
  days?: number;
}

interface SwitchTierDeps {
  db: LocalDb;
  outbox: OutboxRepository;
}

export async function switchTier(input: SwitchTierInput, deps: SwitchTierDeps): Promise<void> {
  const payload: Record<string, unknown> = { user_id: input.userId, tier: input.tier };
  if (input.tier === "FREE" || input.tier === "CLEAR") {
    if (input.days !== undefined) throw new Error(`switchTier: ${input.tier} takes no days`);
  } else {
    const days = input.days;
    if (days === undefined || !Number.isInteger(days) || days < 1 || days > TIER_SWITCH_MAX_DAYS) {
      throw new Error(`switchTier: days must be a whole number from 1 to ${TIER_SWITCH_MAX_DAYS}`);
    }
    payload.days = days;
  }
  await deps.db.runInTransaction(async tx => {
    await deps.outbox.enqueue(tx, {
      op: TIER_SWITCH_OP,
      idempotency_key: `${input.userId}:tier-switch:${generateUUID()}`,
      payload,
    });
  });
}
