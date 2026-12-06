/**
 * The window in which a paid or trial subscription is about to end.
 *
 * Pure, so the notice derivation and its spec state the window once. The GRACE
 * state is not part of it: an expired subscription needs action now, so its
 * banner stays on the chat list (`showsExpiryBanner`).
 */
import type { SubscriptionState } from "./types";

/** A subscription or trial gives notice for this many days before `expires_at`. */
export const RENEW_THRESHOLD_DAYS = 7;

/** The last `RENEW_THRESHOLD_DAYS` of an ACTIVE subscription. */
export function isInformationalExpiryWindow(
  state: SubscriptionState,
  daysUntilExpiry: number | null,
): boolean {
  return (
    state === "ACTIVE" &&
    daysUntilExpiry !== null &&
    daysUntilExpiry > 0 &&
    daysUntilExpiry <= RENEW_THRESHOLD_DAYS
  );
}
