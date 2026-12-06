/**
 * Was this account vanished from another of its devices? — asked on suspicion,
 * answered only by the signed statement.
 *
 * Two things raise the suspicion: the router refusing our wallet with
 * `ACCOUNT_NOT_FOUND`, and the account topic announcing a vanish. Neither is
 * the fact. `confirmAccountVanished` verifies the statement a device of the
 * account signed against the roster this device verified, and ONLY a verified
 * vanish is recorded — the record is what stops the device (`thisDeviceStop`)
 * and erases it silently behind a blank cover (`DeviceRemovedGate`).
 *
 * Single-flight, and at most once a minute: every call a vanished account
 * makes is refused, and each refusal asks again. Once a vanish is recorded it
 * is never asked about again.
 */

import type { VanishCheck } from "@/core/use-cases/deviceIdentity/confirmAccountVanished";
import { AccountEndedError, markAccountEnded } from "@/infrastructure/account/accountEnded";
import type { Logger } from "@/infrastructure/logger";
import { deviceStopOfError } from "@/infrastructure/crypto/deviceRemoved";
import { isStopError } from "@/infrastructure/infraLifetime";

export const VANISH_CHECK_FLOOR_MS = 60_000;

export interface AccountVanishCheckDeps {
  userId: () => string | null;
  /** Already recorded as vanished? Then nothing is left to ask. */
  alreadyVanished: (userId: string) => Promise<boolean>;
  /**
   * This device is vanishing the account itself right now: the refusals that
   * follow its own vanish are its own doing, and its erase is already running.
   * Nothing to ask — and the check would only trip over that erase stopping
   * the connection.
   */
  selfVanishing: () => boolean;
  /** Our own account key, derived without the seed. */
  accountPublicKey: () => Promise<Uint8Array>;
  confirm: (input: { userId: string; accountPublicKey: Uint8Array }) => Promise<VanishCheck>;
  /** Records a VERIFIED vanish and announces it (own-roster topic). */
  record: (userId: string, vanishedAt: string) => Promise<void>;
  logger: Pick<Logger, "info" | "warn" | "error">;
  /**
   * The stack this check belongs to is closing. A check that fails
   * then failed because its RPC was stopped under it, and says so at INFO
   * rather than as a failed check.
   */
  closing: () => boolean;
  now?: () => number;
}

export function makeAccountVanishCheck(deps: AccountVanishCheckDeps): {
  check: (trigger: string) => Promise<void> | null;
} {
  const now = deps.now ?? Date.now;
  let inFlight: Promise<void> | null = null;
  let lastAt = Number.NEGATIVE_INFINITY;

  const check = (trigger: string): Promise<void> | null => {
    const userId = deps.userId();
    const t = now();
    if (!userId || inFlight || deps.selfVanishing() || t - lastAt < VANISH_CHECK_FLOOR_MS) {
      return null;
    }
    lastAt = t;
    inFlight = (async () => {
      if (await deps.alreadyVanished(userId)) return;
      const result = await deps.confirm({
        userId,
        accountPublicKey: await deps.accountPublicKey(),
      });
      if (result.kind === "vanished") {
        deps.logger.warn("account.vanish_verified", { trigger, by: result.byDeviceId });
        // Recorded FIRST: the record and the standing it publishes ("vanished",
        // what mounts the silent erase) run while the stack's lifetime is open. THEN the account
        // has ENDED here — still before the erase is scheduled, which follows
        // the standing's publication: every request fails from now on as `AccountEndedError`,
        // the writers stop, and the latch's own hand-off starts the erase.
        // MUTATION: latched before the record, with the stack closed — nothing ever erases.
        await deps.record(userId, result.vanishedAt);
        markAccountEnded(userId, "vanish-verified");
      } else if (result.kind === "not-vanished") {
        // The router found no account, and no device vanished it: a different
        // fact, reported as itself — nothing is erased.
        deps.logger.error("account.missing_not_vanished", { trigger });
      } else {
        deps.logger.error("account.vanish_unverifiable", { trigger, reason: result.reason });
      }
    })()
      .catch(err => {
        // A request of this account refused after it ended (another path latched it): a state.
        if (err instanceof AccountEndedError) {
          deps.logger.info("account.vanish_check_account_ended", { trigger, reason: err.reason });
          return;
        }
        const fields = { trigger, error: err instanceof Error ? err.message : String(err) };
        const deviceStop = deviceStopOfError(err);
        if (deps.closing() && isStopError(err))
          deps.logger.info("account.vanish_check_ended_by_shutdown", fields);
        // This device is stopped already: the check cannot ask, and
        // that is the fact, not a failed check.
        else if (deviceStop)
          deps.logger.info("account.vanish_check_stopped_device", { ...fields, stop: deviceStop });
        else deps.logger.error("account.vanish_check_failed", fields);
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  };

  return { check };
}
