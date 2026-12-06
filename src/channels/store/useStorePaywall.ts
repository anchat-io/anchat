/**
 * The store Plans screen's state: the store's
 * priced plans, the purchase in progress, and what became of it. Every outcome
 * has its own sentence (`copy.ts`), never one "something went wrong".
 *
 * `useStorePurchase` is the purchase alone (begin, the store's sheet, the claim's
 * outcome), shared by the Plans screen and the store's free-trial welcome so a
 * purchase started from either goes through the one flow.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { logger } from "@/infrastructure/logger";
import type { PricedPlan } from "./driver";
import type { StoreKind } from "./products";
import { PAYWALL_COPY } from "./copy";
import { buyMessage, eventMessage, restoreMessage, type PaywallMessage } from "./paywallMessages";
import { storeBilling } from "./session";

type Busy = "buy" | "restore" | null;

/** A failure is about no one plan. */
function failure(text: string): PaywallMessage {
  return { title: PAYWALL_COPY.plansTitle, text, settled: false };
}

export function useStorePurchase(store: StoreKind) {
  const [busy, setBusy] = useState<Busy>(null);
  const [message, setMessage] = useState<PaywallMessage | null>(null);
  // The store's sheet this hook opened and has not heard the outcome of. The
  // store reports every transaction to every listener — a renewal, a purchase
  // made from another screen, one handed back at launch — and each is claimed
  // by `StoreBilling` on its own; only the outcome of THIS hook's purchase is
  // its to say (the sandbox's renewal every 5 minutes put up
  // "Thank you" over whatever screen was open).
  const awaiting = useRef(false);

  useEffect(() => {
    let alive = true;
    const off = storeBilling(store).subscribe(event => {
      if (!alive || !awaiting.current) return;
      awaiting.current = false;
      setBusy(null);
      setMessage(eventMessage(event));
    });
    return () => {
      alive = false;
      off();
    };
  }, [store]);

  const buy = useCallback(
    async (priced: PricedPlan) => {
      const billing = storeBilling(store);
      setBusy("buy");
      setMessage(null);
      try {
        const replaces = store === "google" ? await billing.heldRenewingToken() : null;
        // Armed before the sheet opens: the store may report the purchase
        // before `buy` returns.
        awaiting.current = true;
        const outcome = await billing.buy(priced, replaces);
        if (outcome.kind !== "sheet_opened") awaiting.current = false;
        const text = buyMessage(outcome);
        // The sheet's own outcome arrives as a purchase event and ends `busy`.
        if (outcome.kind !== "sheet_opened") setBusy(null);
        setMessage(text);
      } catch (err) {
        logger.error("payments.store_buy_failed", err, { store });
        awaiting.current = false;
        setBusy(null);
        setMessage(failure(PAYWALL_COPY.failed));
      }
    },
    [store],
  );

  const restore = useCallback(async () => {
    setBusy("restore");
    setMessage(null);
    try {
      // A sign-in the person closed says nothing (null): their choice, logged at
      // info by StoreBilling, never `store_restore_failed`.
      setMessage(restoreMessage(await storeBilling(store).restore()));
    } catch (err) {
      logger.error("payments.store_restore_failed", err, { store });
      setMessage(failure(PAYWALL_COPY.unavailable));
    } finally {
      setBusy(null);
    }
  }, [store]);

  const manage = useCallback(
    async (productId: string | null) => {
      try {
        await storeBilling(store).manage(productId);
      } catch (err) {
        logger.error("payments.store_manage_failed", err, { store });
        setMessage(failure(PAYWALL_COPY.unavailable));
      }
    },
    [store],
  );

  const clearMessage = useCallback(() => setMessage(null), []);

  return { busy, message, clearMessage, buy, restore, manage };
}

export function useStorePaywall(store: StoreKind) {
  const [plans, setPlans] = useState<PricedPlan[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const purchase = useStorePurchase(store);

  useEffect(() => {
    let alive = true;
    storeBilling(store)
      .pricedPlans()
      .then(
        found => alive && setPlans(found),
        err => {
          logger.error("payments.store_prices_failed", err, { store });
          if (alive) setLoadFailed(true);
        },
      );
    return () => {
      alive = false;
    };
  }, [store]);

  return { plans, loadFailed, ...purchase };
}
