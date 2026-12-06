/**
 * A device the account has admitted, holding the gateway's RESTRICTED token.
 *
 * The roster that lists a device is committed before the gateway opens its
 * session, and the token held stays the restricted one until a refresh. A
 * subscribe made in that window is answered `DEVICE_PENDING_APPROVAL` for the
 * whole frame and held (`WsRpcClient.holdSubscribes`). This asks the session
 * for ONE refresh on the first such hold of a device the account serves; the
 * socket swaps the token in place and retakes its held topics itself once the
 * gateway acknowledges the swap (`RestrictedHolds`), so nothing here depends on
 * the order of `refresh_succeeded` listeners.
 *
 * A device the account has NOT admitted is not asked a refresh: the seed alone
 * reaches the join functions and nothing else (`devicePendingApproval.ts`), and
 * `admitted()` retakes its topics when its roster lists it.
 *
 * One refresh per standing: a retake refused again by a gateway that has not
 * opened the session yet waits for the next admission rather than ask for
 * another refresh in a loop.
 */

import { DEVICE_PENDING_APPROVAL } from "@/auth/devicePendingApproval";
import { logger } from "@/infrastructure/logger";

interface RestrictedSubscribeRetakeDeps {
  /** The account serves this device (it is on its roster and its session is bound). */
  isMember: () => boolean;
  requestRefresh: () => Promise<void>;
}

export class RestrictedSubscribeRetake {
  /** One refresh per standing: set when asked, cleared by `rearm`. */
  private spent = false;

  constructor(private readonly deps: RestrictedSubscribeRetakeDeps) {}

  /** A subscribe was held for this code (`WsRpcClient.onSubscriptionHeld`). */
  held = (code: string): void => {
    if (code !== DEVICE_PENDING_APPROVAL) return;
    if (!this.deps.isMember()) {
      logger.info("session.restricted_wait", { why: "device_not_served" });
      return;
    }
    if (this.spent) return;
    this.spent = true;
    logger.info("session.restricted_refresh_requested", { why: "subscribe_held" });
    this.deps.requestRefresh().catch(err =>
      logger.warn("session.restricted_refresh_failed", {
        why: "subscribe_held",
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  };

  /** The device became served again: the next restricted hold may ask once more. */
  rearm(): void {
    this.spent = false;
  }
}
