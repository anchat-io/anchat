/**
 * Takes the store's handed-back purchases and keeps store lines fresh. Mounted once while the account is
 * served (`useDeviceServing`): a claim needs the account's session.
 *
 * - At start: connect, and claim every purchase the store holds undelivered (a
 *   claim a dead socket cut off is retried here, at the next launch).
 * - On foreground, at most every 10 minutes and only while the account holds a
 *   line of this store: `store.refresh`, so a renewal, a cancel or a refund made
 *   in the store's own settings shows without waiting for the server's pull.
 */
import { useEffect, useRef } from "react";
import { logger } from "@/infrastructure/logger";
import { onAppStanding } from "@/infrastructure/lifecycle/appExcursion";
import { useSubscription } from "@/features/subscription/hooks/useSubscription";
import { holdsLineOf } from "./paywallPlan";
import { refreshDue } from "./refreshPolicy";
import type { StoreKind } from "./products";
import { storeBilling } from "./session";

export function makeStorePaymentsHost(store: StoreKind) {
  return function StorePaymentsHost({ userId }: { userId: string }) {
    const { subscription } = useSubscription(userId);
    const holds = holdsLineOf(store, subscription);
    const holdsRef = useRef(holds);
    holdsRef.current = holds;
    const lastRefresh = useRef<number | null>(null);

    useEffect(() => {
      storeBilling(store)
        .start()
        .catch(err => logger.error("payments.store_start_failed", err, { store }));
    }, [userId]);

    // The user's return (`onAppStanding`): a photo picked refreshes nothing.
    useEffect(() => {
      return onAppStanding(edge => {
        if (edge !== "return") return;
        const now = Date.now();
        if (!refreshDue(holdsRef.current, lastRefresh.current, now)) return;
        lastRefresh.current = now;
        storeBilling(store)
          .refresh()
          .then(
            ok => logger.info("payments.store_refresh", { store, refreshed: ok }),
            err => logger.error("payments.store_refresh_failed", err, { store }),
          );
      });
    }, []);

    return null;
  };
}
