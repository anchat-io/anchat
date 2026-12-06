/**
 * Redeem a gift code for Premium or VIP.
 *
 * The server decides everything: whether the code exists, is live and has a use
 * left, what it grants, and how the grant stacks on what the account holds
 * (`subscription.gift-redeem`). The phone canonicalises what the person typed
 * (src/shared/giftCode.ts: the one spelling the server hashes) and asks once; the
 * grant reaches this device as `subscription.created` and the tier announcement
 * (`user.tier_changed`) like a payment's — nothing is written here, and no tier is
 * decided here.
 *
 * Every refusal reaches the caller as the `RpcError` the server gave, named
 * (`humanizeGiftRedeemError` words each); only a shape the phone can tell is
 * wrong is answered here and sends nothing (`malformed`).
 *
 * `deduped` is the server saying this account's redemption of the code was made
 * already: the app says so (`already_yours`) and does not claim a new grant. It is
 * also what a first answer lost on the way reads as when it is asked again; the
 * tier is on the account either way.
 */

import type { RpcClient } from "@/infrastructure/sync/types";
import { canonicalizeGiftCode } from "@/shared/giftCode";

interface RedeemGiftDeps {
  rpc: Pick<RpcClient, "invoke">;
}

type GiftTier = "PREMIUM" | "VIP";
type GiftPeriod = "1mo" | "6mo" | "1yr";

type GiftRedemption =
  /** Granted now: what the code gave. */
  | { outcome: "redeemed"; tier: GiftTier; period: GiftPeriod; days: number }
  /** This account redeemed the code before (the server's record of it). */
  | { outcome: "already_yours" }
  /** What was typed is not the shape of a code; nothing was sent. */
  | { outcome: "malformed" };

interface RedeemAnswer {
  tier?: unknown;
  period?: unknown;
  days?: unknown;
  deduped?: boolean;
}

const TIMEOUT_MS = 15_000;

const isTier = (v: unknown): v is GiftTier => v === "PREMIUM" || v === "VIP";
const isPeriod = (v: unknown): v is GiftPeriod => v === "1mo" || v === "6mo" || v === "1yr";

export async function redeemGiftCode(
  input: { typed: string },
  deps: RedeemGiftDeps,
): Promise<GiftRedemption> {
  const code = canonicalizeGiftCode(input.typed);
  if (code === null) return { outcome: "malformed" };
  const out = await deps.rpc.invoke<{ code: string }, RedeemAnswer>(
    "subscription.gift-redeem",
    { code },
    { timeoutMs: TIMEOUT_MS },
  );
  if (out.deduped) return { outcome: "already_yours" };
  if (!isTier(out.tier) || !isPeriod(out.period) || typeof out.days !== "number") {
    // The server's answer is the contract: a grant without its tier, period or
    // days is a defect to see, not a message to guess.
    throw new Error("the gift redemption answered a grant without its tier, period or days");
  }
  return { outcome: "redeemed", tier: out.tier, period: out.period, days: out.days };
}
