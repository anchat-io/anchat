/**
 * What each purchase outcome says on the store Plans screen: every outcome its own sentence, never one "something
 * went wrong", in an alert titled with the plan it is about (a Premium purchase said "Premium and VIP" and named no plan). Pure.
 */
import type { PaidTier } from "../types";
import type { BuyOutcome, PurchaseEvent, RestoreOutcome } from "./StoreBilling";
import type { ClaimOutcome } from "./storeServer";
import {
  alreadyEntitledMessage,
  knownTiers,
  PAYWALL_COPY,
  pendingText,
  purchasedText,
  restoredText,
  tierName,
} from "./copy";

/**
 * An alert's words. `settled`: the store took the purchase (bought, or waiting
 * for approval), so whatever invited it has done its job.
 */
export interface PaywallMessage {
  title: string;
  text: string;
  settled: boolean;
}

/** A message about no one plan. */
function plans(text: string): PaywallMessage {
  return { title: PAYWALL_COPY.plansTitle, text, settled: false };
}

/** The title of a message about `tiers`: the one plan's name, or "Plans" for both or an unknown one. */
function titleOf(tiers: readonly (PaidTier | null)[]): string {
  const known = knownTiers(tiers);
  return known?.length === 1 ? tierName(known[0]) : PAYWALL_COPY.plansTitle;
}

function pendingMessage(tiers: readonly (PaidTier | null)[]): PaywallMessage {
  return { title: titleOf(tiers), text: pendingText(tiers), settled: true };
}

/**
 * What a claim's outcome says, for a purchase of `tier`: the plan its PRODUCT is
 * (`StoreBilling.settle`), never the claim answer's best line.
 */
export function claimMessage(outcome: ClaimOutcome, tier: PaidTier | null): PaywallMessage {
  switch (outcome.kind) {
    case "accepted":
      return { title: titleOf([tier]), text: purchasedText(tier), settled: true };
    case "pending":
      return pendingMessage([tier]);
    case "not_found":
      return plans(PAYWALL_COPY.notFound);
    case "other_account":
      return plans(PAYWALL_COPY.otherAccount);
    case "not_ours":
      return plans(PAYWALL_COPY.notOurs);
    case "unavailable":
      return plans(PAYWALL_COPY.unavailable);
  }
}

/** What a purchase event says, or null for a sheet the person closed. */
export function eventMessage(event: PurchaseEvent): PaywallMessage | null {
  switch (event.kind) {
    case "claimed":
      return claimMessage(event.outcome, event.tier);
    case "pending":
      return pendingMessage([event.tier]);
    case "cancelled":
      return null;
    case "failed":
      return plans(PAYWALL_COPY.failed);
  }
}

/** What `buy` says when no sheet opened, or null (a sheet open, or closed by the person). */
export function buyMessage(outcome: BuyOutcome): PaywallMessage | null {
  switch (outcome.kind) {
    case "sheet_opened":
      return null;
    case "cancelled":
      return null;
    case "already_entitled":
      return {
        title: tierName(outcome.tier),
        text: alreadyEntitledMessage(outcome.store),
        settled: false,
      };
    case "rate_limited":
      return plans(PAYWALL_COPY.rateLimited);
    case "unavailable":
      return plans(PAYWALL_COPY.unavailable);
  }
}

/** What a restore says, or null for a store sign-in the person closed. */
export function restoreMessage(summary: RestoreOutcome): PaywallMessage | null {
  if (summary.kind === "cancelled") return null;
  const outcomes = summary.claims.map(c => c.outcome);
  if (outcomes.some(o => o.kind === "other_account")) return plans(PAYWALL_COPY.otherAccount);
  if (summary.pending.length > 0) return pendingMessage(summary.pending);
  if (outcomes.some(o => o.kind === "unavailable") || !summary.refreshed) {
    return plans(PAYWALL_COPY.unavailable);
  }
  const restored = summary.claims.filter(c => c.outcome.kind === "accepted").map(c => c.tier);
  if (restored.length > 0) {
    return { title: titleOf(restored), text: restoredText(restored), settled: false };
  }
  return plans(PAYWALL_COPY.restoredNone);
}
