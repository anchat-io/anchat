/**
 * The erase of a device the gateway refused as revoked, moved out of
 * JwtSessionManager unchanged (that file was far over its length cap).
 */

import { authStore } from "@/state/stores/authStore";
import { logger } from "@/infrastructure/logger";
import { teardownLog } from "@/infrastructure/logger/teardownLog";
import { isVanishInProgress } from "@/shared/vanishInProgress";
import { isTeardownInFlight } from "@/shared/teardownInFlightError";
import type { RevocationJudgment } from "@/infrastructure/auth/gatewayRevocation";

/**
 * Start the erase of a device the gateway refused as revoked. NOT awaited:
 * this runs inside a refresh, and the erase (a teardown) would otherwise
 * wait on a refresh it is itself part of — a Forget that began with its own
 * `requestRefresh` and joined this one would never finish.
 *
 * Stands down while another teardown owns the screen (a logout, a Forget, a
 * duress wipe, a vanish): a removal erase started inside someone else's
 * teardown would join it and leave the person holding the phone no way to
 * tell what ran. The stand-down loses nothing. A plain logout runs a refresh
 * of its own, meets this same refusal there (or in its server logout — the two
 * legs whose DEVICE_REVOKED shape Orama's auth handlers are known to emit; its
 * push delete is wired defensively on the same classifier) and itself
 * becomes the removal erase (accountTeardown
 * `escalate`) — it does not wait for this one. A
 * Forget, a duress wipe and a vanish already erase. Nothing is said in a
 * release build about a revoke that was met, but a FAILED erase is not
 * stealth — a device still holding the seed of an account that refused it —
 * and is reported through `logger.error`.
 */
export function eraseRemovedDevice(
  rootId: string | null,
  userId: string | null,
  opts: { neverAdmitted?: true } = {},
): void {
  if (!rootId || !userId) {
    throw new Error("the gateway refused this device as revoked, but no account is signed in");
  }
  if (authStore.getIsLoggingOut() || isVanishInProgress()) {
    teardownLog.info("jwt.device_revoked_stood_down", {});
    return;
  }
  teardownLog.warn("jwt.device_revoked_erasing", {});
  void import("@/features/auth/appLock/appLockDestruct")
    .then(({ eraseAfterRemoval }) => eraseAfterRemoval(rootId, userId, opts))
    .catch(err => {
      // A teardown that cannot answer a removal already owns the screen (a
      // plain logout begun in the window before its gate went up): not a
      // failure. That logout runs its own refresh, meets this same refusal
      // and erases (accountTeardown `escalate`); if it somehow does not, the
      // account's next sign-in is refused the same way and erases then.
      if (isTeardownInFlight(err)) {
        teardownLog.info("jwt.device_revoked_deferred_to_running_teardown", {});
        return;
      }
      logger.error("removal.silent_erase_failed", err, { source: "gateway" });
    });
}

/**
 * What a revocation the judge said holds does to this phone. A device the account
 * removed, and a join it denied, are erased — the second told it was not added, never that its
 * recovery phrase may be in someone else's hands. A recovery the account stopped
 * (`recovery.cancel` denies the recovering session) is NOT erased behind the person's back: the
 * recovery's own screen says it stopped (`recordRecoveryStopped` → status `stopped`), and the
 * person removes the account from there. NOT awaited, like the erase: it runs inside a refresh.
 *
 * The record is written through the open infra only when it is the refused account's; with
 * any other (or none) there is no screen of that account to tell, and the phone is erased as a
 * never-admitted one — the outcome the refusal already decided, with the notice it owes.
 */
export function actOnGatewayRevocation(
  judgment: Extract<RevocationJudgment, { act: "erase" }>,
  rootId: string | null,
  userId: string | null,
): void {
  if (judgment.basis !== "not_a_member") {
    eraseRemovedDevice(rootId, userId);
    return;
  }
  if (judgment.path === "join") {
    eraseRemovedDevice(rootId, userId, { neverAdmitted: true });
    return;
  }
  void stopRecoveryHere(rootId, userId);
}

async function stopRecoveryHere(rootId: string | null, userId: string | null): Promise<void> {
  try {
    // Imported here, not at the top: the composition root imports the session manager that
    // calls this, and a cycle at load time reads half a module.
    const { tryGetLocalFirstInfra } = await import("@/infrastructure/CompositionRoot");
    const { recordRecoveryStopped } = await import("@/core/use-cases/deviceAdmission/recovery");
    const infra = tryGetLocalFirstInfra();
    if (!infra || !userId || infra.selfUserId() !== userId) {
      logger.warn("removal.recovery_stop_without_account", { open: infra !== null });
      eraseRemovedDevice(rootId, userId, { neverAdmitted: true });
      return;
    }
    await recordRecoveryStopped(
      { userId, nowIso: new Date().toISOString() },
      {
        db: infra.db,
        admission: infra.ownDeviceAdmissionRepo,
        escrowOpeningKey: infra.profileEscrow,
      },
    );
    logger.warn("removal.recovery_stopped", {});
  } catch (err) {
    logger.error("removal.recovery_stop_failed", err);
  }
}
