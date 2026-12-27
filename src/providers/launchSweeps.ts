import { onPhoneStoreOpen } from "@/infrastructure/phoneStore/phoneStoreVerdict";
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

/** The launch's sweeps started in this process (`startLaunchSweepsAtOpen`). */
let launchSweepsStarted = false;

/**
 * `start`, once per process, once the phone store is open (`onPhoneStoreOpen`): at once when it
 * is, else at its open. The once-flag is taken only then, so a tree mounted while the store was
 * opening and taken down before it opened consumes nothing, and the next mount starts them.
 * Answers the cancel (the effect's cleanup): a cancelled start never runs.
 */
export function startLaunchSweepsAtOpen(start: () => void): () => void {
  return onPhoneStoreOpen(() => {
    // Once per process, not per mount: a provider mounted again (a second root, a remount)
    // would start the chain again under a sign-in already under way.
    // MUTATION: run per mount — a second chain deletes what a sign-up just made.
    if (launchSweepsStarted) return;
    launchSweepsStarted = true;
    start();
  });
}
