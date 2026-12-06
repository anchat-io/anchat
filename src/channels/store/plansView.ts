/**
 * What the store Plans screen draws for the tier the person is looking at: one card per period the
 * store sells, the per-month figure, the yearly saving, and the one button that
 * says what it buys. Pure, so every figure is held by a spec without a renderer.
 *
 * Every price shown is the store's own string. The per-month figure and the
 * saving are derived from the store's NUMERIC price of the same answer, in its
 * currency, never from a table of ours; a figure that cannot be derived (no
 * monthly plan, another currency) is not drawn.
 */
import type { PaidTier } from "../types";
import type { PricedPlan } from "./driver";
import type { PlanOffer } from "./paywallPlan";
import { PLAN_PERIODS, type PlanPeriod } from "./products";
import {
  PAYWALL_COPY,
  alreadyEntitledMessage,
  periodLabel,
  startTrialLabel,
  trialThenLine,
} from "./copy";

const PERIOD_MONTHS: Record<PlanPeriod, number> = { "1m": 1, "6m": 6, "1y": 12 };
const MONTHS_PER_YEAR = 12;
/** The period selected when the screen opens. */
export const DEFAULT_PERIOD: PlanPeriod = "1y";
/** Guards the floor against a ratio that lands a hair below a whole percent. */
const PERCENT_EPSILON = 1e-9;

const tierName = (tier: PaidTier) => (tier === "VIP" ? "VIP" : "Premium");

/** The offers of `tier`, one per period the store returned, in period order. */
export function offersOfTier(offers: readonly PlanOffer[], tier: PaidTier): PlanOffer[] {
  return PLAN_PERIODS.flatMap(period => {
    const offer = offers.find(o => o.priced.plan.tier === tier && o.priced.plan.period === period);
    return offer ? [offer] : [];
  });
}

/**
 * The offer the buy button acts on: the period selected when the store sells
 * it, else the default period, else the first period it sells; null when it
 * sells nothing of this tier.
 */
export function selectedOffer(
  tierOffers: readonly PlanOffer[],
  period: PlanPeriod,
): PlanOffer | null {
  const of = (p: PlanPeriod) => tierOffers.find(o => o.priced.plan.period === p) ?? null;
  return of(period) ?? of(DEFAULT_PERIOD) ?? tierOffers[0] ?? null;
}

/** "$15.00 / month": the plan's price spread over its months, in the store's currency. */
export function perMonthLabel(priced: PricedPlan, locale?: string): string {
  const months = PERIOD_MONTHS[priced.plan.period];
  const figure = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: priced.currency,
  }).format(priced.price / months);
  return `${figure} / month`;
}

/**
 * The whole percent a year saves against twelve months of the monthly plan,
 * rounded down; null when the store returned no monthly or no yearly plan of
 * this tier, when the two are in different currencies, or when a year saves
 * nothing.
 */
export function yearlySavePercent(plans: readonly PricedPlan[], tier: PaidTier): number | null {
  const of = (p: PlanPeriod) =>
    plans.find(x => x.plan.tier === tier && x.plan.period === p) ?? null;
  const monthly = of("1m");
  const yearly = of("1y");
  if (!monthly || !yearly || monthly.currency !== yearly.currency) return null;
  const saved = 1 - yearly.price / (MONTHS_PER_YEAR * monthly.price);
  const percent = Math.floor(saved * 100 + PERCENT_EPSILON);
  return percent > 0 ? percent : null;
}

/** The yearly card's badge, or null for none. */
export function bestValueBadge(percent: number | null): string | null {
  return percent === null ? null : `${PAYWALL_COPY.bestValue} · Save ${percent}%`;
}

export interface BuyButton {
  label: string;
  /** The line under the button: what a trial turns into, or why it cannot be bought here. */
  note: string | null;
  enabled: boolean;
}

/**
 * The button for the selected offer, saying exactly what it buys. Premium 1
 * month with the store's free trial for this person starts the trial; a plan
 * held from this store is current; one a renewing line of the other store
 * covers is not sold here.
 */
export function buyButton(offer: PlanOffer): BuyButton {
  const { plan, displayPrice, trial } = offer.priced;
  const buyLabel = `Buy ${tierName(plan.tier)} · ${periodLabel(plan.period)} — ${displayPrice}`;
  if (offer.kind === "current") return { label: PAYWALL_COPY.current, note: null, enabled: false };
  if (offer.kind === "held_elsewhere") {
    return { label: buyLabel, note: alreadyEntitledMessage(offer.store), enabled: false };
  }
  if (trial && plan.tier === "PREMIUM" && plan.period === "1m") {
    return {
      label: startTrialLabel(trial),
      note: trialThenLine(trial, displayPrice),
      enabled: true,
    };
  }
  return { label: buyLabel, note: null, enabled: true };
}
