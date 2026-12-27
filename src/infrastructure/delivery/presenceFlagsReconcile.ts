/**
 * Online status and last seen are one value for the whole account: Ghost Trail
 * on, no contact sees them, a contact in a conversation this account excepted
 * included (`DoorKeeper.showsPresenceTo`). The server enforces it: under Ghost
 * Trail every door answers hidden, whatever its flag (door-presence).
 *
 * An earlier build flagged shown the doors handed to an excepted contact (a
 * DM's own exception, or a co-member of a private group this account excepted),
 * and nothing flags them again until Ghost Trail is toggled. So once per account
 * on a device, when it first acts for the account and Ghost Trail is on, every
 * handed door is flagged hidden (`syncPresenceFlags`) — the stored flags then say
 * what the server answers. All of them, not only the excepted contacts' of
 * today: an exception gone since (a group left) leaves no trace of the door it
 * showed.
 *
 * ONE PASS, AND IDEMPOTENT. The pass is stored as done (per-account
 * phone-store keys, as the update sweep's last build) only after its transaction
 * committed the flags to the outbox, which sends them across a restart. A kill
 * before the mark runs the pass again at the next start: a hide of a hidden
 * door matches nothing on the server. Ghost Trail off, nothing is queued and the
 * pass is done: a later toggle on hides every door. A sign-out clears the mark,
 * and the next start runs it again — harmless.
 */

import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";

import { logger } from "@/infrastructure/logger";
import type { DoorKeeper } from "./doorKeeper";

/** The per-account key that says the pass ran on this device. */
export const presenceFlagsReconciledKey = (userId: string) =>
  `@anchat:presence_flags_no_exception:${userId}`;

export interface PresenceFlagsReconcileDeps {
  userId: string;
  doors: Pick<DoorKeeper, "syncPresenceFlags">;
}

export type PresenceFlagsReconcileResult =
  { kind: "already-done" } | { kind: "reconciled"; hidden: number };

export async function reconcilePresenceFlagsOnce(
  deps: PresenceFlagsReconcileDeps,
): Promise<PresenceFlagsReconcileResult> {
  const key = presenceFlagsReconciledKey(deps.userId);
  // MUTATION: the mark not read — every start queues the hides again and spends the
  //   account's door-flag budget on no-ops.
  if ((await phoneStorage.getItem(key)) !== null) return { kind: "already-done" };
  const flagged = await deps.doors.syncPresenceFlags({ onlyWhileHidden: true });
  await phoneStorage.setItem(key, "1");
  const hidden = flagged?.hidden ?? 0;
  logger.info("doors.presence_flags_reconciled", { hidden });
  return { kind: "reconciled", hidden };
}
