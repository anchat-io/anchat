/**
 * Is the account being torn down on a device its server still holds at arm's
 * length? A join or a recovery in progress: no verified roster lists
 * this device yet, and the gateway refuses its session everything but its own
 * session and the functions open to pending devices. Such a device
 * never did what a member does — it has no mailbox, so no row names a push topic
 * of it (the keeper attaches at admission), and its outbox is held
 * (`standingHoldsWrites`) — so a teardown has no push topic to clear and no
 * queue to drain, and asking for either only earns a 403 or a wait (when push was still a device row: a 403 on its listing).
 *
 * Read from this device's own records, the same answer the admission cover and
 * the outbox hold read (`thisDeviceStanding`), never inferred from a refusal.
 * Its own module so the teardown's specs can state it.
 */

import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { readDeviceInstallId } from "@/data/crypto/v2/deviceInstallId";
import { standingHoldsWrites, thisDeviceStanding } from "@/infrastructure/crypto/deviceStanding";
import type { AdmissionPath } from "@/data/repositories/OwnDeviceAdmissionRepository";
import { openRestorePath } from "@/data/repositories/AccountRestoreRepository";

/**
 * The admission path (join or recovery) the signed-in account's device is on
 * while the server holds it pending, or null when it is not held back (a
 * member, a genesis, any other standing). Throws when the records cannot be
 * read — the caller says so, and does not take that for either answer.
 */
export async function admissionHoldOf(userId: string): Promise<AdmissionPath | null> {
  const infra = getLocalFirstInfra();
  const deviceId = await readDeviceInstallId(infra.devicePrekeySecretRepo);
  const standing = await thisDeviceStanding(
    {
      ownRoster: infra.ownRosterRepo,
      admission: infra.ownDeviceAdmissionRepo,
      openRestorePath: id => openRestorePath(infra.db, id),
    },
    userId,
    deviceId,
    infra.serverClock.nowMs(),
  );
  return standing.kind === "admission" && standingHoldsWrites(standing)
    ? standing.admission.path
    : null;
}
