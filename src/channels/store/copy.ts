/**
 * The store builds' payment words.
 * Pure, so a spec holds every sentence to the copy rules without rendering:
 *
 * - no NFT, and no other way to pay (App Store 3.1.1(a), Play payments policy):
 *   a store build names its own store and nothing else;
 * - the price is always the store's string, never a figure of ours;
 * - what the subscription does at renewal, and where it is cancelled (3.1.2(c)).
 */
import type { Subscription } from "@/features/subscription/types";
import { formatUserError, PAYMENT_ERRORS } from "@/shared/errorMessages";
import { formatExpiryDate } from "@/features/subscription/tier";
import type { TrialOffer } from "./driver";
import type { PaidTier } from "../types";
import { PLAN_TIERS, type PlanPeriod, type StoreKind } from "./products";

interface StoreNames {
  /** The store, as a person says it. */
  store: string;
  /** What the store links a purchase to. */
  account: string;
  /** Where its subscriptions are managed and cancelled. */
  manage: string;
}

export const STORE_NAMES: Record<StoreKind, StoreNames> = {
  apple: {
    store: "the App Store",
    account: "Apple Account",
    manage: "Settings, your name, Subscriptions",
  },
  google: {
    store: "Google Play",
    account: "Google account",
    manage: "the Play Store, Payments and subscriptions, Subscriptions",
  },
};

/** Who learns what. Says nothing about any other way to pay. */
export function storePaymentPrivacy(store: StoreKind): string {
  const n = STORE_NAMES[store];
  const by = store === "apple" ? "Apple" : "Google";
  return (
    `Subscriptions are bought through ${n.store}. Your purchase is linked to your ${n.account} by ${by}. ` +
    `AnChat does not receive your ${n.account}, your email or your payment method; it receives a ` +
    "purchase reference that identifies your subscription and nothing about you."
  );
}

/** App Store 5.1.1(v): deleting the account is not cancelling the subscription. */
export function storeVanishWarning(store: StoreKind): string {
  const n = STORE_NAMES[store];
  return `Deleting your account does not cancel a subscription bought through ${n.store}. Cancel it in ${n.manage}.`;
}

/** The renewal terms shown above the buttons (App Store 3.1.2(c)). */
export function storeRenewalTerms(store: StoreKind): string {
  const n = STORE_NAMES[store];
  const charged =
    store === "apple"
      ? "Payment is charged to your Apple Account when you confirm the purchase."
      : "Payment is charged to your Google account when you confirm the purchase.";
  return (
    `${charged} The subscription renews automatically at the same price and length unless you cancel it ` +
    `at least 24 hours before the end of the current period. Manage or cancel it in ${n.manage}.`
  );
}

export function periodLabel(period: PlanPeriod): string {
  if (period === "1m") return "1 month";
  if (period === "6m") return "6 months";
  return "1 year";
}

const DAYS_PER_WEEK = 7;

/**
 * How long a free trial lasts, in the words a person counts it in: a week is
 * "7 days" (what the store's own sheet says), a month or a year as itself.
 */
export function trialSpan(trial: TrialOffer): string {
  const days =
    trial.unit === "day" ? trial.count : trial.unit === "week" ? trial.count * DAYS_PER_WEEK : null;
  if (days !== null) return days === 1 ? "1 day" : `${days} days`;
  return trial.count === 1 ? `1 ${trial.unit}` : `${trial.count} ${trial.unit}s`;
}

/** "7 days free". */
export function trialLabel(trial: TrialOffer): string {
  return `${trialSpan(trial)} free`;
}

/** The button that starts a free trial: "Start free week" for the week the stores offer. */
export function startTrialLabel(trial: TrialOffer): string {
  return trialSpan(trial) === "7 days" ? "Start free week" : "Start free trial";
}

/** The store's free-trial welcome's title: "Try Premium free for 7 days". */
export function introWelcomeTitle(trial: TrialOffer): string {
  return `Try Premium free for ${trialSpan(trial)}`;
}

export const INTRO_WELCOME_COPY = {
  notNow: "Not now",
  close: "Got it",
} as const;

/** What a free trial turns into, under its button: "7 days free, then $4.99 / month". */
export function trialThenLine(trial: TrialOffer, monthlyDisplayPrice: string): string {
  return `${trialLabel(trial)}, then ${monthlyDisplayPrice} / month`;
}

export const PAYWALL_COPY = {
  heading: "Choose a plan",
  restore: "Restore purchases",
  manage: "Manage subscription",
  current: "Current plan",
  loadingPrices: "Loading plans…",
  noPlans: formatUserError(PAYMENT_ERRORS.noPlans),
  /** The title of an alert that is about no one plan (an error, nothing to restore, both plans). */
  plansTitle: "Plans",
  /** A store line's own state, under its plan (the alert names the plan: `pendingText`). */
  pending: "Your purchase is waiting for approval. Your plan starts once it is approved.",
  otherAccount: formatUserError(PAYMENT_ERRORS.otherAccount),
  notOurs: formatUserError(PAYMENT_ERRORS.notOurs),
  notFound: formatUserError(PAYMENT_ERRORS.notFound),
  unavailable: formatUserError(PAYMENT_ERRORS.unavailable),
  rateLimited: formatUserError(PAYMENT_ERRORS.rateLimited),
  failed: formatUserError(PAYMENT_ERRORS.failed),
  restoredNone: "No purchases to restore were found.",
  bestValue: "Best value",
} as const;

/** A plan as the person reads it: "Premium", "VIP". */
export function tierName(tier: PaidTier): string {
  return tier === "VIP" ? "VIP" : "Premium";
}

/**
 * The plans a message is about: distinct, Premium first; null when any is a
 * product this build has no plan for (the words then name no plan, never a guess).
 */
export function knownTiers(tiers: readonly (PaidTier | null)[]): PaidTier[] | null {
  if (tiers.length === 0 || tiers.some(t => t === null)) return null;
  return PLAN_TIERS.filter(t => tiers.includes(t));
}

const named = (tiers: readonly PaidTier[]) => tiers.map(tierName).join(" and ");

/** What the alert says after a purchase the server accepted. */
export function purchasedText(tier: PaidTier | null): string {
  return tier
    ? `Thank you. Your ${tierName(tier)} plan is being confirmed and will appear in a moment.`
    : "Thank you. Your plan is being confirmed and will appear in a moment.";
}

/** What the alert says of purchases that wait for approval (Ask to Buy, a Play payment not made). */
export function pendingText(tiers: readonly (PaidTier | null)[]): string {
  const known = knownTiers(tiers);
  if (!known) return PAYWALL_COPY.pending;
  return known.length > 1
    ? `Your ${named(known)} purchases are waiting for approval. Your plans start once they are approved.`
    : `Your ${named(known)} purchase is waiting for approval. Your plan starts once it is approved.`;
}

/** What "Restore purchases" says of the purchases the server accepted. */
export function restoredText(tiers: readonly (PaidTier | null)[]): string {
  const known = knownTiers(tiers);
  if (!known) return "Your purchases were restored.";
  return known.length > 1
    ? `Your ${named(known)} plans were restored.`
    : `Your ${named(known)} plan was restored.`;
}

export function alreadyEntitledMessage(store: StoreKind): string {
  return `You already have this plan through ${STORE_NAMES[store].store}. Manage it there.`;
}

/**
 * The line the plan card shows for a store line: the
 * state says WHY, the dates say how long. Null for a line that is not a store's.
 */
export function storeLineStatus(sub: Subscription): string | null {
  if (sub.source !== "APPLE" && sub.source !== "GOOGLE") return null;
  const store: StoreKind = sub.source === "APPLE" ? "apple" : "google";
  const ends = formatExpiryDate(sub.expires_at);
  const until = formatExpiryDate(sub.access_until);
  switch (sub.state) {
    case "PENDING":
      return PAYWALL_COPY.pending;
    case "GRACE":
    case "BILLING_RETRY":
    case "ON_HOLD":
      return `There's a problem with your payment: update it in ${STORE_NAMES[store].store}.`;
    case "REVOKED":
      return "This purchase was refunded and the plan has ended.";
    case "EXPIRED":
      return until ? `This plan ended on ${until}.` : "This plan has ended.";
    case "PAUSED":
      return `Your subscription is paused in ${STORE_NAMES[store].store}.`;
    case "CANCELED":
      return ends ? `Cancelled. Your plan ends on ${ends}.` : "Cancelled.";
  }
  if (sub.pending_tier && ends) {
    return `Changes to ${sub.pending_tier === "VIP" ? "VIP" : "Premium"} on ${ends}.`;
  }
  if (sub.store_offer === "TRIAL" && ends) return `Free trial until ${ends}, then it renews.`;
  return ends ? `Renews on ${ends}.` : null;
}
