import { sweepRetiredSnapshotMarks } from "@/infrastructure/sync/retiredSnapshotMarks";

/**
 * The launch's sweeps, in two parts that fail apart.
 *
 * The sweeps of what belongs to accounts no longer on the device read the account registry
 * strictly, and stop by throwing when it cannot be read. The old snapshot marks need no
 * registry: they go for every user id. So they go first, in their own `try`, and a launch whose
 * registry cannot be read still removes them. Both parts are best effort and silent by design —
 * the next launch tries again.
 */
export async function runLaunchSweeps(accountSweeps: () => Promise<void>): Promise<void> {
  try {
    await sweepRetiredSnapshotMarks();
  } catch {
    // Best effort: the next launch tries again.
  }
  try {
    await accountSweeps();
  } catch {
    // Best effort: the next launch tries again.
  }
}
