/**
 * The owner answered "was this you?" with yes.
 *
 * One use case for every place that asks — the device list and the app-wide
 * alert — so the answer is recorded the same way wherever it is given, and
 * every screen still asking hears that it has been answered.
 *
 * FOR THE DEVICES THE OWNER WAS SHOWN, and no others. A device that joined
 * between the screen drawing and the tap has not been seen, and "yes" to a
 * list is not "yes" to what was not on it.
 */

import type { Tx } from "@/infrastructure/db";
import type { OwnRosterRepository } from "@/data/repositories/OwnRosterRepository";
import { ownRosterTopic } from "@/data/crypto/v2/ownRosterDiff";

export async function acknowledgeNewDevices(
  userId: string,
  shownDeviceIds: readonly string[],
  deps: {
    db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
    ownRoster: Pick<OwnRosterRepository, "acknowledgeDevice">;
  },
): Promise<void> {
  await deps.db.runInTransaction(async tx => {
    for (const deviceId of shownDeviceIds) {
      await deps.ownRoster.acknowledgeDevice(userId, deviceId, tx);
    }
    // Post-commit, so anything re-reading sees the cleared row.
    tx.emit(ownRosterTopic(userId));
  });
}
