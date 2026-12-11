/**
 * Sees the APK's crypto payments through: mounted once while
 * the account is serving, it asks the server to credit every payment not yet
 * answered for good — at launch, at every reconnect and when the app comes to
 * the front (`resumePayments`). A payment the app died in the middle of is found
 * in the wallet's own send journal. A final refusal stays in the pending store,
 * and the Plans screen names it.
 *
 * No server sweep backs this: the phone that paid holds the signature, and it
 * asks until it is answered.
 */
import { useEffect, useRef } from "react";
import { logger } from "@/infrastructure/logger";
import { onAppStanding } from "@/infrastructure/lifecycle/appExcursion";
import { resumePayments } from "./payFlow";
import { useRootId } from "./paymentSession";
import { usePayDeps } from "./usePayDeps";

/** At most one pass at a time; a reason to ask during one asks again after it. */
export function DirectPaymentsHost(_props: { userId: string }) {
  const rootId = useRootId();
  const { deps, onConnection } = usePayDeps(rootId);
  const running = useRef(false);
  const again = useRef(false);

  useEffect(() => {
    if (!deps || !onConnection) return;
    let live = true;
    const pass = async () => {
      if (running.current) {
        again.current = true;
        return;
      }
      running.current = true;
      try {
        do {
          again.current = false;
          const out = await resumePayments(deps);
          for (const r of out) {
            if (r.kind !== "waiting") logger.info("crypto_pay.resumed", { outcome: r.kind });
          }
        } while (again.current && live);
      } catch (err) {
        logger.error("crypto_pay.resume_failed", err);
      } finally {
        running.current = false;
      }
    };
    void pass();
    const offState = onConnection(connected => {
      if (connected) void pass();
    });
    // The user's return (`onAppStanding`): a photo picked resumes nothing.
    const offStanding = onAppStanding(edge => {
      if (edge === "return") void pass();
    });
    return () => {
      live = false;
      offState();
      offStanding();
    };
  }, [deps, onConnection]);

  return null;
}
