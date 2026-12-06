/**
 * What a sign-in the gateway refused means for the account it was for.
 *
 * A signed-out phone keeps the seed of an account for the account picker, so a
 * sign-in can be refused as a REVOKED DEVICE: the account removed this phone
 * while it was signed out. That is a fact about the device, where every other
 * definitive refusal says only that this wallet cannot sign in here — so it is
 * the one that erases the account from the phone, and the login screen says
 * why (`removedDeviceNotice`). The classifier is the session's own
 * (`isDeviceRevokedRefusal`: the code AND the 403), so a `SIGN_IN_CLOSED` or a
 * `DEVICE_REVOKED` of any other status keeps the behaviour it had.
 */

import { isDeviceRevokedRefusal } from "@/auth/signInFailure";
import { logger } from "@/infrastructure/logger";
import { eraseAfterRefusedSignIn } from "@/features/auth/appLock/appLockDestruct";

/**
 * "erased": the refusal was the revoked-device one and the account is gone from
 * this phone; the login screen shows the notice, and no error text applies.
 * "not_removed": any other failure; the caller handles it as before.
 * "gateway_misbehaving": it was the revoked-device refusal and the proof it
 * claims does not hold: a statement attached to it
 * that the account's key did not sign, that names another install, account or
 * namespace, or a revocation the SDK finds invalid. Nothing is erased, and the
 * gateway is reported at error level — it is the party at fault.
 * "unproven": it was the revoked-device refusal and nothing from the account
 * backs it (an operator's or a function's revoke, or one older than the
 * statement): no claim was made, so no claim was false. Nothing is erased.
 * Two facts, two outcomes, two messages (AUTH-048, AUTH-049).
 * "erase_failed": it was the revoked-device refusal, and the erase could not
 * run (another teardown in flight, an unreadable registry). Reported through
 * `logger.error`, visible in a release build — a phone still holding the seed
 * of an account that refused it is not stealth. The caller then shows the
 * refusal itself (AUTH-042), whose advice — remove the account from this phone
 * and add it again — is what is left for the person to do.
 */
export type RefusedSignInOutcome =
  | "erased"
  | "not_removed"
  | "erase_failed"
  | "gateway_misbehaving"
  | "unproven";

export async function eraseAccountRefusedAsRemoved(
  err: unknown,
  rootId: string,
  account: { address: string; userId: string | null },
): Promise<RefusedSignInOutcome> {
  if (!isDeviceRevokedRefusal(err)) return "not_removed";
  // The gateway's word is checked before the account goes: an erase on a revocation that does not hold is the gateway's
  // doing, not the account's.
  const { judgeRefusalForAccount } = await import("@/infrastructure/auth/gatewayRevocationLive");
  const judgment = await judgeRefusalForAccount(err, {
    address: account.address,
    rootId,
    userId: account.userId,
  });
  if (judgment.act === "withhold") {
    return judgment.gatewayMisbehaving ? "gateway_misbehaving" : "unproven";
  }
  try {
    await eraseAfterRefusedSignIn(
      rootId,
      account.address,
      judgment.basis === "not_a_member" ? { neverAdmitted: true } : {},
    );
    return "erased";
  } catch (eraseErr) {
    logger.error("removal.sign_in_erase_failed", eraseErr, { source: "sign_in" });
    return "erase_failed";
  }
}
