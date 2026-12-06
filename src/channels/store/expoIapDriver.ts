/**
 * The store driver over `expo-iap` (StoreKit 2 on iOS, Play Billing 9 on
 * Android). The ONE file that imports the library
 * (`tests/specs/channel-seam.test.ts`), so the rest of the app never holds one of
 * its objects and the library can be replaced here alone.
 *
 * Not used: the library's own receipt verification (`verifyPurchase*`, IAPKit),
 * its hook (`useIAP`) and its Android acknowledge: our server asks Apple and
 * Google itself and acknowledges Google purchases.
 */
import {
  deepLinkToSubscriptions,
  endConnection,
  fetchProducts,
  finishTransaction,
  getAvailablePurchases,
  getPendingTransactionsIOS,
  initConnection,
  isEligibleForIntroOfferIOS,
  isUserCancelledError,
  purchaseErrorListener,
  purchaseUpdatedListener,
  requestPurchase,
  restorePurchases,
  type ExpoPurchaseError,
  type ProductSubscription,
  type Purchase,
  type PurchaseAndroid,
  type PurchaseIOS,
} from "expo-iap";
import type {
  PricedPlan,
  PurchaseFailure,
  PurchaseRequest,
  RequestOutcome,
  RestoreOutcome,
  StoreDriver,
  StoreKind,
  StorePurchase,
} from "./driver";
import { appleProductId, googleSubscriptionId, storeQueryIds } from "./products";
import { googlePricedPlans, iosPricedPlan } from "./storeOffers";

function toStorePurchase(store: StoreKind, p: Purchase): StorePurchase {
  // A driver serves one store, so an Apple driver only ever sees StoreKit's
  // purchases: its transaction id is what the server asks Apple about. Google's
  // is the purchase token.
  const claimId = store === "apple" ? (p as PurchaseIOS).transactionId : p.purchaseToken;
  if (typeof claimId !== "string" || claimId === "") {
    throw new Error(`expo-iap reported a ${store} purchase of ${p.productId} without its id`);
  }
  return {
    store,
    productId: p.productId,
    pending: p.purchaseState === "pending",
    claimId,
    autoRenewing: p.isAutoRenewing,
    handle: p,
  };
}

function toFailure(error: ExpoPurchaseError): PurchaseFailure {
  if (isUserCancelledError(error)) return { kind: "cancelled" };
  return { kind: "failed", code: String(error.code), message: error.message };
}

async function subscriptions(ids: string[]): Promise<ProductSubscription[]> {
  const found = await fetchProducts({ skus: ids, type: "subs" });
  return (found ?? []).filter((p): p is ProductSubscription => p.type === "subs");
}

async function applePricedPlans(bundleId: string): Promise<PricedPlan[]> {
  const products = await subscriptions(storeQueryIds("apple", bundleId));
  const out: PricedPlan[] = [];
  for (const product of products) {
    if (product.platform !== "ios") continue;
    const groupId = product.subscriptionGroupIdIOS;
    // Eligibility is the store's: an offer is shown only to whom StoreKit gives it.
    const eligible = groupId ? await isEligibleForIntroOfferIOS(groupId) : false;
    const priced = iosPricedPlan(bundleId, product, eligible);
    if (priced) out.push(priced);
  }
  return out;
}

export function expoIapDriver(store: StoreKind): StoreDriver {
  return {
    store,
    async connect() {
      const ok = await initConnection();
      if (!ok) throw new Error(`the ${store} billing service refused the connection`);
    },
    async disconnect() {
      await endConnection();
    },
    async pricedPlans(bundleId) {
      if (store === "apple") return applePricedPlans(bundleId);
      return googlePricedPlans(await subscriptions(storeQueryIds("google", bundleId)));
    },
    async request(bundleId, req: PurchaseRequest): Promise<RequestOutcome> {
      if (store === "google" && !req.offerToken) {
        throw new Error("a Google Play plan cannot be bought without its offer");
      }
      try {
        if (store === "apple") {
          await requestPurchase({
            type: "subs",
            request: {
              apple: { sku: appleProductId(bundleId, req.plan), appAccountToken: req.ref },
            },
          });
        } else {
          const sku = googleSubscriptionId(req.plan.tier);
          await requestPurchase({
            type: "subs",
            request: {
              google: {
                skus: [sku],
                subscriptionOffers: [{ sku, offerToken: req.offerToken as string }],
                obfuscatedAccountId: req.ref,
                purchaseToken: req.replacesPurchaseToken,
              },
            },
          });
        }
      } catch (err) {
        // The person closed the sheet: expo-iap rejects with ErrorCode.UserCancelled
        // ("user-cancelled", "PurchaseError: User cancelled the purchase flow").
        // A choice, not a failure; every other rejection is one.
        if (isUserCancelledError(err)) return "cancelled";
        throw err;
      }
      return "opened";
    },
    onPurchase(listener) {
      const sub = purchaseUpdatedListener(p => listener(toStorePurchase(store, p)));
      return () => sub.remove();
    },
    onPurchaseError(listener) {
      const sub = purchaseErrorListener(e => listener(toFailure(e)));
      return () => sub.remove();
    },
    async finish(purchase) {
      if (store === "google") return;
      await finishTransaction({ purchase: purchase.handle as Purchase, isConsumable: false });
    },
    async unfinished() {
      if (store === "apple") {
        return (await getPendingTransactionsIOS()).map(p => toStorePurchase(store, p));
      }
      const held = await getAvailablePurchases();
      return held
        .filter(p => (p as PurchaseAndroid).isAcknowledgedAndroid !== true)
        .map(p => toStorePurchase(store, p));
    },
    async held() {
      return (await getAvailablePurchases()).map(p => toStorePurchase(store, p));
    },
    async restore(): Promise<RestoreOutcome> {
      try {
        await restorePurchases();
      } catch (err) {
        // The person closed the App Store sign-in that `AppStore.sync()` shows:
        // OpenIAP names it ErrorCode.UserCancelled ("user-cancelled", from
        // StoreKitError.userCancelled / SKError.paymentCancelled). A choice, not a
        // failure; every other rejection is one.
        if (isUserCancelledError(err)) return { kind: "cancelled" };
        throw err;
      }
      const purchases = (await getAvailablePurchases()).map(p => toStorePurchase(store, p));
      return { kind: "restored", purchases };
    },
    async openManage(packageName, productId) {
      await deepLinkToSubscriptions(
        store === "google" ? { packageNameAndroid: packageName, skuAndroid: productId } : null,
      );
    },
  };
}
