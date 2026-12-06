/**
 * The one writer of a `tier_overrides` row (the account's TEST TIER, migration
 * 0311) as the server holds it, and the one reader of it off the wire.
 *
 * The development build's tier switch (serverless/subscription-tier-switch, devnet
 * the development namespace only) sets it; while it holds it decides the account's tier above
 * every entitlement line and the NFT (`tierWithin.ts`, `getUserTier`). Two paths
 * deliver it, with the same fields: the live `subscription.test_tier` and the
 * snapshot (`sync.backfill` page 0, `tier_overrides`).
 *
 *   tier   FREE, PREMIUM or VIP; null when the owner cleared it
 *   until  the end of a PREMIUM or VIP test tier; null for FREE and for none
 *
 * Monotonic on `server_seq`, which every delivery carries: a snapshot read before
 * a later switch never puts the earlier tier back. A row missing a field, or with
 * a value outside its set, is the server's bug: it is said (thrown).
 */

import type { Tx } from "@/infrastructure/db";
import { TEST_TIERS, type TestTier } from "@/domain/subscription/line";

export interface TierOverrideRow {
  user_id: string;
  tier: TestTier | null;
  until: string | null;
  updated_at: string;
  server_seq: number;
}

/** The row as an event or the snapshot carries it, checked field by field. */
export function tierOverrideOf(raw: unknown, where: string, serverSeq: unknown): TierOverrideRow {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${where}: a test tier that is not an object`);
  }
  const row = raw as Record<string, unknown>;
  const userId = row.user_id;
  if (typeof userId !== "string" || userId === "") {
    throw new Error(`${where}: a test tier without user_id`);
  }
  const updatedAt = row.updated_at;
  if (typeof updatedAt !== "string" || updatedAt === "") {
    throw new Error(`${where}: a test tier without updated_at`);
  }
  if (!("tier" in row)) throw new Error(`${where}: a test tier without tier`);
  const tier = row.tier;
  if (
    tier !== null &&
    !(typeof tier === "string" && (TEST_TIERS as readonly string[]).includes(tier))
  ) {
    throw new Error(`${where}: test tier ${String(tier)} is not known`);
  }
  if (!("until" in row)) throw new Error(`${where}: a test tier without until`);
  const until = row.until;
  if (until !== null && (typeof until !== "string" || until === "")) {
    throw new Error(`${where}: until is not a string`);
  }
  // The table's own rule: PREMIUM and VIP end, FREE and none do not.
  if ((tier === "PREMIUM" || tier === "VIP") !== (until !== null)) {
    throw new Error(`${where}: test tier ${String(tier)} with until ${String(until)}`);
  }
  if (typeof serverSeq !== "number" || !Number.isInteger(serverSeq) || serverSeq <= 0) {
    throw new Error(`${where}: a test tier without its server_seq`);
  }
  return {
    user_id: userId,
    tier: tier as TestTier | null,
    until: until as string | null,
    updated_at: updatedAt,
    server_seq: serverSeq,
  };
}

export async function upsertTierOverride(tx: Tx, row: TierOverrideRow): Promise<void> {
  await tx.execute(
    `INSERT INTO tier_overrides (user_id, tier, until, updated_at, server_seq)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       tier = excluded.tier,
       until = excluded.until,
       updated_at = excluded.updated_at,
       server_seq = excluded.server_seq
     WHERE tier_overrides.server_seq IS NULL
        OR excluded.server_seq > tier_overrides.server_seq`,
    [row.user_id, row.tier, row.until, row.updated_at, row.server_seq],
  );
}
