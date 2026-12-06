/**
 * When a refresh must not start, or must not write a session.
 * Moved out of JwtSessionManager, which was far over its length cap.
 */

import { authStore } from "@/state/stores/authStore";
import { getConnectionLayer } from "@/infrastructure/sync/connection";
import { isVanishInProgress } from "@/shared/vanishInProgress";

/**
 * The SDK storage's session slot names another account than authStore, or none
 * at all. An account switch sets the slot to B before authStore flips to B, and
 * a refresh in that window would read B's refresh token with A's address. Two
 * different facts, two reasons: a slot that is another account's, and a slot
 * that was never set.
 */
export function sessionSlotMismatch(auth: { rootId: string | null }): string | null {
  const slot = getConnectionLayer().getSessionAccount();
  if (slot === auth.rootId) return null;
  return slot === null ? "no_session_slot" : "session_slot_is_not_the_signed_in_account";
}

/** Why a refresh nobody asked for (the owed run) must not start now; null when it may. */
export function unaskedRunStandDown(auth: { rootId: string | null }): string | null {
  if (authStore.getIsLoggingOut()) return "logging_out";
  if (isVanishInProgress()) return "vanish";
  return sessionSlotMismatch(auth);
}

/** What a refresh was started for, taken when it began. */
interface RefreshBegan {
  rootId: string | null;
  walletAddress: string | null;
  /** Begun inside a teardown: the teardown's own explicit refresh, which may finish. */
  inTeardown: boolean;
}

export function refreshBegan(auth: {
  rootId: string | null;
  walletAddress: string | null;
}): RefreshBegan {
  return {
    rootId: auth.rootId,
    walletAddress: auth.walletAddress,
    inTeardown: authStore.getIsLoggingOut() || isVanishInProgress(),
  };
}

/**
 * Called once the wallet has signed, BEFORE the signature is sent to the
 * gateway: whether the refresh may still write a session. A wipe that began
 * while the sign was pending, a sign-out, another account, or an account switch
 * all say no — the signature is dropped and nothing is written back after the
 * logout cleared it. A refresh that began inside a teardown is that teardown's
 * own and is not stopped by it.
 */
export function refreshAbandonedReason(began: RefreshBegan): string | null {
  const now = authStore.getState();
  if (
    now.status !== "authenticated" ||
    now.rootId !== began.rootId ||
    now.walletAddress !== began.walletAddress
  ) {
    return "account_changed";
  }
  if (!began.inTeardown && (authStore.getIsLoggingOut() || isVanishInProgress())) {
    return "teardown_started";
  }
  return sessionSlotMismatch(now);
}
