/**
 * Confirm the handles a screen is about to draw (by a private evaluation, the name never sent).
 *
 * A screen that shows `@name` for other people gives this hook the people it
 * shows. For each whose claimed username is not yet confirmed
 * (`verifiedHandle` is null) it runs `verifyHandle` — one at a time, at most
 * `MAX_PER_SCREEN` of them: each confirmation spends one of this device's day of
 * VERIFY tokens (30: their own budget, so the checks never spend the
 * person's searches), and a list of five hundred members must not spend them on
 * rows nobody is looking at. The result lands in the local row (`handle_verified_for`) and
 * the screen re-renders through the usual `users_changed`; the hook returns
 * nothing, because the row is the answer.
 *
 * It is triggered by what is on screen, not by a timer. A refusal or a failed
 * call leaves the handle hidden (`username-unverified`) and asks again only when
 * the set changes; once the day's verify tokens are spent, no check asks anything
 * (not even the door) until the server's next issuance (`verifyHandle`'s gate,
 * per own account).
 */
import { useEffect, useMemo } from "react";

import { verifyHandle } from "@/core/use-cases/directory/verifyHandle";
import { ENV } from "@/config/env";
import {
  anonymousDirectoryInvoke,
  directoryWiring,
} from "@/infrastructure/directory/directoryWiring";
import { logger } from "@/infrastructure/logger";
import { authStore } from "@/state/stores/authStore";
import { unverifiedClaimsKey, type HandleClaim } from "@/shared/handleClaims";
import { useInfra } from "./useInfraReactivity";

export function useVerifiedHandles(users: ReadonlyArray<HandleClaim | null | undefined>): void {
  const infra = useInfra();
  const key = useMemo(() => unverifiedClaimsKey(users), [users]);

  useEffect(() => {
    if (!infra || key === "") return;
    // The own account whose verify tokens pay; none signed in, nothing to check for.
    const account = authStore.getState().userId;
    if (!account) return;
    let cancelled = false;
    void (async () => {
      for (const claim of key.split(",")) {
        if (cancelled) return;
        const userId = claim.split("|")[0];
        try {
          const { tokens, usernameTags } = directoryWiring();
          await verifyHandle(userId, {
            account,
            now: () => infra.serverClock.nowMs(),
            directory: { namespace: ENV.NAMESPACE_ID, invoke: anonymousDirectoryInvoke, tokens },
            usernameTags,
            db: infra.db,
          });
        } catch (err) {
          logger.warn("handle.verify_failed", {
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [infra, key]);
}
