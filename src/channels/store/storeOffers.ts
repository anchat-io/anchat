/**
 * From the store's product answer to the plans the Plans screen prices. Pure: written over the few fields read, so a spec feeds
 * it the shapes StoreKit and Play Billing answer with, without the library.
 *
 * Every price is the store's own string (`displayPrice` / a pricing phase's
 * `formattedPrice`): localized, tax-inclusive, and the one Play requires the app
 * to show. A plan whose answer lacks what pricing it needs is left out and
 * logged by the caller, never priced from a table of our own. The numeric price
 * and its currency come from the same answer, never from a table either: a plan
 * whose answer lacks them is left out the same way.
 */
import type { PricedPlan, TrialOffer } from "./driver";
import {
  GOOGLE_TRIAL_OFFER_ID,
  PLAN_PERIODS,
  PLAN_TIERS,
  STORE_PLANS,
  appleProductId,
  googleBasePlanIds,
  googleSubscriptionId,
} from "./products";

type Unit = TrialOffer["unit"];
const UNITS: readonly Unit[] = ["day", "week", "month", "year"];

interface OfferShape {
  id: string;
  type?: string | null;
  paymentMode?: string | null;
  period?: { unit: string; value: number } | null;
  periodCount?: number | null;
  basePlanIdAndroid?: string | null;
  offerTokenAndroid?: string | null;
  pricingPhasesAndroid?: {
    pricingPhaseList: {
      billingCycleCount: number;
      billingPeriod: string;
      formattedPrice: string;
      priceAmountMicros: string;
      priceCurrencyCode: string;
      recurrenceMode: number;
    }[];
  } | null;
}

export interface IosProductShape {
  id: string;
  displayPrice: string;
  price?: number | null;
  currency: string;
  subscriptionOffers?: OfferShape[] | null;
}

export interface AndroidProductShape {
  id: string;
  platform: string;
  subscriptionOffers?: OfferShape[] | null;
}

/** Play states an amount in millionths of the currency unit. */
const MICROS_PER_UNIT = 1_000_000;

/** Play's `RecurrenceMode.INFINITE_RECURRING`: the plan's own, renewing price. */
const INFINITE_RECURRING = 1;

function isUnit(value: string): value is Unit {
  return (UNITS as readonly string[]).includes(value);
}

/** Apple: the introductory free trial StoreKit lists, if this person may have it. */
function iosTrial(product: IosProductShape, eligible: boolean): TrialOffer | null {
  if (!eligible) return null;
  const offer = (product.subscriptionOffers ?? []).find(
    o => o.type === "introductory" && o.paymentMode === "free-trial",
  );
  if (!offer?.period || !isUnit(offer.period.unit)) return null;
  return { unit: offer.period.unit, count: offer.period.value * (offer.periodCount ?? 1) };
}

export function iosPricedPlan(
  bundleId: string,
  product: IosProductShape,
  introEligible: boolean,
): PricedPlan | null {
  const plan = STORE_PLANS.find(p => appleProductId(bundleId, p) === product.id);
  if (!plan) return null;
  const price = product.price;
  if (typeof price !== "number" || !Number.isFinite(price) || price <= 0 || !product.currency) {
    return null;
  }
  return {
    plan,
    displayPrice: product.displayPrice,
    price,
    currency: product.currency,
    trial: iosTrial(product, introEligible),
    offerToken: null,
  };
}

/** `P1W` → 1 week, `P7D` → 7 days: an ISO 8601 period as Play states a phase. */
export function parseIsoPeriod(iso: string): TrialOffer | null {
  const m = /^P(\d+)([DWMY])$/.exec(iso);
  if (!m) return null;
  const unit: Unit = { D: "day", W: "week", M: "month", Y: "year" }[
    m[2] as "D" | "W" | "M" | "Y"
  ] as Unit;
  return { unit, count: Number(m[1]) };
}

function phases(offer: OfferShape) {
  return offer.pricingPhasesAndroid?.pricingPhaseList ?? [];
}

/** The free phase of a Play offer, when it opens with one. */
function freePhase(offer: OfferShape): TrialOffer | null {
  const first = phases(offer)[0];
  if (!first || first.priceAmountMicros !== "0") return null;
  const period = parseIsoPeriod(first.billingPeriod);
  if (!period) return null;
  return { unit: period.unit, count: period.count * Math.max(1, first.billingCycleCount) };
}

/**
 * Google: one priced plan per base plan Play sells. The price is the base plan's
 * renewing phase; the offer bought is the trial (`trial-1w`) when Play lists it
 * (Play lists an offer only to a person eligible for it), else the base plan's own.
 * A plan with more than one base plan id (Premium 6 months, `googleBasePlanIds`)
 * is priced from the first one Play lists a buyable offer of, and carries that
 * id for `store.begin`: the production app lists `p6m-v2`, the development app `p6m`.
 */
export function googlePricedPlans(products: AndroidProductShape[]): PricedPlan[] {
  const out: PricedPlan[] = [];
  for (const tier of PLAN_TIERS) {
    const product = products.find(
      p => p.platform === "android" && p.id === googleSubscriptionId(tier),
    );
    if (!product) continue;
    for (const period of PLAN_PERIODS) {
      const buyable = (product.subscriptionOffers ?? []).filter(o => o.offerTokenAndroid);
      const basePlanId = googleBasePlanIds({ tier, period }).find(id =>
        buyable.some(o => o.basePlanIdAndroid === id),
      );
      if (!basePlanId) continue;
      const offers = buyable.filter(o => o.basePlanIdAndroid === basePlanId);
      const renewing = offers.flatMap(phases).find(ph => ph.recurrenceMode === INFINITE_RECURRING);
      if (!renewing) continue;
      const price = Number(renewing.priceAmountMicros) / MICROS_PER_UNIT;
      if (!Number.isFinite(price) || price <= 0 || !renewing.priceCurrencyCode) continue;
      const trialOffer = offers.find(o => o.id === GOOGLE_TRIAL_OFFER_ID && freePhase(o));
      const baseOffer = offers.find(o => !freePhase(o));
      const chosen = trialOffer ?? baseOffer;
      if (!chosen?.offerTokenAndroid) continue;
      out.push({
        plan: { tier, period },
        displayPrice: renewing.formattedPrice,
        price,
        currency: renewing.priceCurrencyCode,
        trial: trialOffer ? freePhase(trialOffer) : null,
        offerToken: chosen.offerTokenAndroid,
        googleBasePlanId: basePlanId,
      });
    }
  }
  return out;
}
