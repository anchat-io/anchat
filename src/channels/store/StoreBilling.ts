/**
 * The store billing adapter: the purchase,
 * its claim on our server, and the store's finish, in that order.
 *
 * 1. `buy`: `store.begin` mints the binding reference; the store's sheet opens
 *    with it (Apple `appAccountToken`, Google `obfuscatedAccountId`).
 * 2. The store reports the purchase (`onPurchase`; also every unfinished one at
 *    each start, which is how a claim cut off by a dead socket is retried).
 * 3. `settle`: `store.claim` names it to our server, which asks Apple or Google
 *    and writes what they answer. The tier arrives on every device by sync.
 * 4. Only then, or on a refusal the contract marks "finish", the store is told the
 *    purchase is delivered. Anything else leaves it unfinished, to be handed back.
 *
 * Logs name the store, the product and the outcome; never a transaction id, a
 * purchase token or the reference.
 */
import type { PricedPlan, StoreDriver, StorePurchase } from "./driver";
import type { PaidTier } from "../types";
import { serverProductId, tierOfStoreProductId, type StoreKind } from "./products";
import {
  beginStorePurchase,
  claimStorePurchase,
  refreshStoreLines,
  type BeginOutcome,
  type ClaimOutcome,
  type StoreRpc,
} from "./storeServer";

export interface StoreLog {
  info(event: string, fields: Record<string, unknown>): void;
  error(event: string, err: unknown, fields: Record<string, unknown>): void;
}

export interface StoreBillingDeps {
  driver: StoreDriver;
  /** The account's RPC, asked at each call: a session may be replaced. */
  rpc: () => StoreRpc;
  /** The running app's bundle id / package name. */
  bundleId: string;
  log: StoreLog;
}

/**
 * What became of a purchase the store reported, or of a sheet that closed.
 * `tier` is the plan the purchased PRODUCT is (`tierOfStoreProductId`), decided
 * once in `settle`; null for a product this build has no plan for (logged
 * `payments.store_product_unknown`). Never the claim answer's tier: that is the
 * account's best line, VIP for a VIP holder who bought Premium.
 */
export type PurchaseEvent =
  | { kind: "claimed"; productId: string; tier: PaidTier | null; outcome: ClaimOutcome }
  | { kind: "pending"; productId: string; tier: PaidTier | null }
  | { kind: "cancelled" }
  | { kind: "failed"; code: string };

export type BuyOutcome =
  | Exclude<BeginOutcome, { kind: "ref" }>
  | { kind: "sheet_opened" }
  /** The person closed the store's sheet without buying: their choice, not a failure. */
  | { kind: "cancelled" };

/** A restored purchase's claim, with the plan its product is (null: no plan of this build). */
export interface RestoredClaim {
  tier: PaidTier | null;
  outcome: ClaimOutcome;
}

export interface RestoreSummary {
  kind: "restored";
  found: number;
  claims: RestoredClaim[];
  /** The plans of the restored purchases that wait for approval. */
  pending: (PaidTier | null)[];
  refreshed: boolean;
}

/** What "Restore purchases" came to: a summary, or the store's sign-in closed by the person. */
export type RestoreOutcome = RestoreSummary | { kind: "cancelled" };

export class StoreBilling {
  private readonly listeners = new Set<(e: PurchaseEvent) => void>();
  private readonly inFlight = new Set<string>();
  private detach: (() => void)[] = [];
  private started: Promise<void> | null = null;

  constructor(private readonly deps: StoreBillingDeps) {}

  get store(): StoreKind {
    return this.deps.driver.store;
  }

  /** Connects and takes every purchase the store holds unfinished. Once; again after a failure. */
  start(): Promise<void> {
    if (!this.started) {
      this.started = this.connectAndSettle().catch(err => {
        this.started = null;
        throw err;
      });
    }
    return this.started;
  }

  private async connectAndSettle(): Promise<void> {
    const { driver } = this.deps;
    await driver.connect();
    this.detach = [
      driver.onPurchase(p => void this.settleReported(p)),
      driver.onPurchaseError(f =>
        this.emit(f.kind === "cancelled" ? f : { kind: "failed", code: f.code }),
      ),
    ];
    for (const purchase of await driver.unfinished()) await this.settleReported(purchase);
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    await this.started;
    for (const off of this.detach) off();
    this.detach = [];
    this.started = null;
    await this.deps.driver.disconnect();
  }

  subscribe(listener: (e: PurchaseEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Each listener on its own: one that throws is logged and never turns the
   * purchase into a "failed" event for the others (it was settled already).
   */
  private emit(event: PurchaseEvent): void {
    for (const l of this.listeners) {
      try {
        l(event);
      } catch (err) {
        this.deps.log.error("payments.store_listener_failed", err, {
          store: this.store,
          event: event.kind,
        });
      }
    }
  }

  async pricedPlans(): Promise<PricedPlan[]> {
    await this.start();
    return this.deps.driver.pricedPlans(this.deps.bundleId);
  }

  /**
   * Opens the store's sheet for `priced`. `replacesPurchaseToken` is Google's
   * held subscription when this is a change of plan.
   */
  async buy(priced: PricedPlan, replacesPurchaseToken: string | null): Promise<BuyOutcome> {
    await this.start();
    const { driver, bundleId, log } = this.deps;
    const productId = serverProductId(driver.store, bundleId, priced.plan, priced.googleBasePlanId);
    const begun = await beginStorePurchase(this.deps.rpc(), driver.store, productId);
    log.info("payments.store_begin", { store: driver.store, productId, outcome: begun.kind });
    if (begun.kind !== "ref") return begun;
    const opened = await driver.request(bundleId, {
      plan: priced.plan,
      ref: begun.ref,
      offerToken: priced.offerToken,
      replacesPurchaseToken,
    });
    if (opened === "cancelled") {
      log.info("payments.store_buy_cancelled", { store: driver.store, productId });
      return { kind: "cancelled" };
    }
    return { kind: "sheet_opened" };
  }

  /** A purchase the store reported: claim it, then finish it when the claim says so. */
  private async settleReported(purchase: StorePurchase): Promise<void> {
    try {
      const event = await this.settle(purchase);
      if (event) this.emit(event);
    } catch (err) {
      this.deps.log.error("payments.store_settle_failed", err, {
        store: purchase.store,
        productId: purchase.productId,
      });
      this.emit({ kind: "failed", code: "SETTLE_FAILED" });
    }
  }

  /** Null when the same purchase is already being settled. */
  async settle(purchase: StorePurchase): Promise<PurchaseEvent | null> {
    const { driver, log } = this.deps;
    const tier = this.tierOf(purchase);
    if (purchase.pending) {
      log.info("payments.store_pending", { store: purchase.store, productId: purchase.productId });
      return { kind: "pending", productId: purchase.productId, tier };
    }
    if (this.inFlight.has(purchase.claimId)) return null;
    this.inFlight.add(purchase.claimId);
    try {
      const outcome = await claimStorePurchase(this.deps.rpc(), purchase.store, purchase.claimId);
      log.info("payments.store_claim", {
        store: purchase.store,
        productId: purchase.productId,
        outcome: outcome.kind,
        finish: outcome.finish,
      });
      if (outcome.finish) await driver.finish(purchase);
      return { kind: "claimed", productId: purchase.productId, tier, outcome };
    } finally {
      this.inFlight.delete(purchase.claimId);
    }
  }

  /**
   * The plan the purchased product is. A product that is no plan of this build
   * is still claimed: the server decides it (it refuses one it does not sell,
   * STORE_UNKNOWN_PRODUCT → not_ours, finished, and the person reads
   * PAYWALL_COPY.notOurs); the words then name no plan.
   */
  private tierOf(purchase: StorePurchase): PaidTier | null {
    const tier = tierOfStoreProductId(purchase.store, this.deps.bundleId, purchase.productId);
    if (!tier) {
      this.deps.log.error(
        "payments.store_product_unknown",
        new Error("the store reported a product that is no plan of this build"),
        { store: purchase.store, productId: purchase.productId },
      );
    }
    return tier;
  }

  /**
   * "Restore purchases" (App Store 3.1.1): the store's own restore, every
   * purchase it returns claimed, then the account's lines re-read.
   */
  async restore(): Promise<RestoreOutcome> {
    await this.start();
    const { driver, log } = this.deps;
    const restored = await driver.restore();
    if (restored.kind === "cancelled") {
      log.info("payments.store_restore_cancelled", { store: driver.store });
      return { kind: "cancelled" };
    }
    const { purchases } = restored;
    const claims: RestoredClaim[] = [];
    const pending: (PaidTier | null)[] = [];
    for (const purchase of purchases) {
      const event = await this.settle(purchase);
      if (event?.kind === "pending") pending.push(event.tier);
      if (event?.kind === "claimed") claims.push({ tier: event.tier, outcome: event.outcome });
    }
    const refreshed = await refreshStoreLines(this.deps.rpc());
    log.info("payments.store_restore", {
      store: this.store,
      found: purchases.length,
      pending: pending.length,
      refreshed: refreshed.kind,
    });
    return {
      kind: "restored",
      found: purchases.length,
      claims,
      pending,
      refreshed: refreshed.kind === "refreshed",
    };
  }

  /** The store's purchase token of a held, renewing subscription: a change of plan replaces it. */
  async heldRenewingToken(): Promise<string | null> {
    await this.start();
    const held = (await this.deps.driver.held()).find(p => p.autoRenewing && !p.pending);
    return held ? held.claimId : null;
  }

  async refresh(): Promise<boolean> {
    const res = await refreshStoreLines(this.deps.rpc());
    return res.kind === "refreshed";
  }

  async manage(productId: string | null): Promise<void> {
    await this.deps.driver.openManage(this.deps.bundleId, productId);
  }
}
