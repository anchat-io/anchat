/**
 * The two ways off the admission cover. Seen on a device: a phone
 * waiting out a 24-hour recovery could not go back to its other accounts — the
 * cover's only way out was "Sign out of this device", which erases the account
 * here, its recovery's keys included, so the recovery was lost.
 *
 *   use another account  a plain logout. The account's database (its admission
 *                        row, its device identity), its seed and its hardware
 *                        device key stay on the phone; the request or the
 *                        recovery goes on at the server. The picker shows the
 *                        account as waiting, and signing in again lands on the
 *                        same admission screen — which completes a recovery that
 *                        came due meanwhile. The returning session runs on the
 *                        same device key (`sessionKeyGate` judges it "held"), so
 *                        the session the recovery or the request recorded is
 *                        still this phone's, and the server admits it by that
 *                        `did`.
 *   remove               the erase: the account, its keys and whatever it was
 *                        waiting for go from this phone.
 *
 * Offered only while the account actually waits — a join request with the
 * account's devices, a recovery counting down — so the picker's label is never
 * a wait that is not there. The one other place it is offered is the choice: the phone has sent nothing and waits for nobody, so the row is
 * left with NO label and reads like any signed-out account; signing in again
 * returns to the choice.
 */

import type { OwnDeviceAdmissionRow } from "@/data/repositories/OwnDeviceAdmissionRepository";
import { SeedStorage, type DeviceAccountWaiting } from "@/data/crypto/mnemonic/SeedStorage";
import {
  logoutAndForget,
  type LogoutForgetOptions,
  type TeardownRun,
} from "@/features/settings/services/accountTeardown";
import { authStore } from "@/state/stores/authStore";

/** What the account waits for on this phone, or null when it waits for nothing now. */
export function waitOf(admission: OwnDeviceAdmissionRow): DeviceAccountWaiting | null {
  if (admission.path === "join" && admission.status === "requested") return { kind: "join" };
  if (admission.path === "recovery" && admission.status === "waiting") {
    return { kind: "recovery", executeAfterMs: admission.execute_after_ms };
  }
  return null;
}

/** Has this phone sent nothing yet, the owner not having chosen how to join? */
function isChoosing(admission: OwnDeviceAdmissionRow): boolean {
  return admission.path === "join" && admission.status === "choosing";
}

/** May the cover offer "Use another account" for this admission? */
export function canSwitchAway(admission: OwnDeviceAdmissionRow): boolean {
  return waitOf(admission) !== null || isChoosing(admission);
}

type LeaveDeps = Pick<LogoutForgetOptions, "lockWallet" | "navigate">;

/**
 * Keep this account on the phone, waiting, and sign out of it. The picker's
 * label is recorded FIRST: a sign-out that went through with no label would
 * leave a waiting account on the picker that looks like any other. A record
 * that cannot be written stops the sign-out, and the caller says so.
 */
export async function switchToAnotherAccount(
  admission: OwnDeviceAdmissionRow,
  deps: LeaveDeps,
): Promise<TeardownRun> {
  const wait = waitOf(admission);
  if (!wait && !isChoosing(admission)) {
    throw new Error("switchToAnotherAccount: this account is not waiting");
  }
  const { userId, rootId } = authStore.getState();
  if (!rootId || userId !== admission.user_id) {
    throw new Error("switchToAnotherAccount: the signed-in account is not the one waiting");
  }
  // A choice waits for no one: no label, and none left over from before.
  await SeedStorage.setDeviceAccountWaiting(rootId, wait);
  return logoutAndForget({ forgetSeed: false, userId, ...deps });
}

/** Erase this account from the phone — what it waits for goes with it. */
export function removeAccountHere(deps: LeaveDeps): Promise<TeardownRun> {
  return logoutAndForget({
    forgetSeed: true,
    userId: authStore.getState().userId ?? null,
    ...deps,
  });
}
