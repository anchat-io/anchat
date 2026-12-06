/**
 * What the app needs from a store's billing library, in the app's own words. `expoIapDriver.ts` is the one implementation and
 * the one file that imports the library; replacing the library (our own module,
 * if the audit of expo-iap ever finds a problem) is replacing that file.
 *
 * Nothing here carries a store's raw object out to the app except `handle`, which
 * only the driver reads back (to finish the purchase it came from).
 */
import type { PlanPeriod, StoreKind, StorePlan } from "./products";

/** A free trial the store will apply to this plan for this person. */
export interface TrialOffer {
  unit: "day" | "week" | "month" | "year";
  count: number;
}

/** A plan with the store's own localized, tax-inclusive price. */
export interface PricedPlan {
  plan: StorePlan;
  displayPrice: string;
  /**
   * The same price as a number, with its ISO 4217 currency, as the store states
   * it (StoreKit `price` / `currency`, Play's renewing phase `priceAmountMicros` /
   * `priceCurrencyCode`). Never shown as the price: only what the Plans screen
   * derives from it (the per-month figure, the yearly saving).
   */
  price: number;
  currency: string;
  /** Set only when the store says this person is eligible for it. */
  trial: TrialOffer | null;
  /** Google: the offer token Billing buys with. Apple: null. */
  offerToken: string | null;
  /**
   * Google: the base plan Play listed the plan under, named to `store.begin`
   * (`serverProductId`): Premium 6 months is `p6m-v2` on the production app and `p6m` on
   * the development app (products.ts). Apple: absent.
   */
  googleBasePlanId?: string;
}

/** A purchase the store reports (new, redelivered or restored). */
export interface StorePurchase {
  store: StoreKind;
  /** Apple: the product id. Google: the subscription id (`premium`, `vip`). */
  productId: string;
  /** Ask to Buy, or a Play payment not yet made: nothing is granted. */
  pending: boolean;
  /**
   * What `store.claim` names the purchase by: Apple's
   * transaction id, Google's purchase token. Sent to our server only.
   */
  claimId: string;
  autoRenewing: boolean;
  /** The library's own object, for `finish`. Opaque to everything else. */
  handle: unknown;
}

/** Why a purchase sheet ended without a purchase. */
export type PurchaseFailure =
  | { kind: "cancelled" }
  | { kind: "failed"; code: string; message: string };

/** What opening the sheet came to: shown (the outcome follows by listener), or closed unbought. */
export type RequestOutcome = "opened" | "cancelled";

/**
 * What the store's restore came to: what it holds now, or a sign-in sheet the
 * person closed (Apple's `AppStore.sync()` asks for the Apple Account) — their
 * choice, not a failure.
 */
export type RestoreOutcome =
  | { kind: "restored"; purchases: StorePurchase[] }
  | { kind: "cancelled" };

export interface PurchaseRequest {
  plan: StorePlan;
  /** The binding reference `store.begin` minted (appAccountToken / obfuscatedAccountId). */
  ref: string;
  /** Google: the offer token of the plan (`PricedPlan.offerToken`). */
  offerToken: string | null;
  /** Google: the token of the subscription this one replaces (a change of plan). */
  replacesPurchaseToken: string | null;
}

export interface StoreDriver {
  readonly store: StoreKind;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  /** The plans the store sells to this person, priced. A plan it does not sell is absent. */
  pricedPlans(bundleId: string): Promise<PricedPlan[]>;
  /**
   * Opens the store's purchase sheet. The outcome arrives by `onPurchase` /
   * `onPurchaseError`, except a sheet the person closed without buying, which
   * the library reports by rejecting this call: that is `"cancelled"`, a
   * person's choice and not a failure. Any other rejection is thrown.
   */
  request(bundleId: string, request: PurchaseRequest): Promise<RequestOutcome>;
  onPurchase(listener: (purchase: StorePurchase) => void): () => void;
  onPurchaseError(listener: (failure: PurchaseFailure) => void): () => void;
  /**
   * Tells the store the purchase is delivered. Only after the server accepted it.
   * Apple: StoreKit's `finish()`. Google: nothing reaches the store, because our
   * server acknowledges Play purchases itself and the client must not; an unacknowledged one is handed back until the server has.
   */
  finish(purchase: StorePurchase): Promise<void>;
  /** The purchases not yet delivered: StoreKit's unfinished, Play's unacknowledged. */
  unfinished(): Promise<StorePurchase[]>;
  /** The subscriptions the store holds for this person now. */
  held(): Promise<StorePurchase[]>;
  /**
   * The store's own restore (`AppStore.sync()` / a purchases query), then what it
   * holds. A sign-in the person closed is `"cancelled"`; any other rejection is thrown.
   */
  restore(): Promise<RestoreOutcome>;
  /** The store's subscription management page. */
  openManage(packageName: string, productId: string | null): Promise<void>;
}

export type { PlanPeriod, StoreKind, StorePlan };
