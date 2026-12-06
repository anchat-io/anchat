/**
 * The directories an account leaves on the device, erased for certain before
 * the account can be on it again.
 *
 * A Forget deletes the account's database, its decrypted files and the sealed
 * files of its queued uploads, and the file system may refuse any of them. That
 * refusal is deliberately not reported (a refused delete shown anywhere
 * is proof a wipe happened), and the launch sweep deletes the leftovers of an
 * account that is no longer on the device. The sweep keeps the directories of
 * every account that IS on it, and an account that is added again before the next
 * launch is on it: its half-erased database opened as its own, beside a wrap key
 * that no longer opens what is sealed in it (`purgeWalletArtifacts` destroys it).
 *
 * So the erase is a debt the account carries (`purgeLedger`, by user id): armed
 * before the wipe, settled when the directories are verified gone, and settled
 * by whoever finds it owed first — the Forget itself, the launch/foreground
 * retry, or the account being built again (`createLocalFirstInfra`), which
 * builds nothing until it is. A re-import does not cancel it.
 *
 * Silent on the destructive path, like every erase here: the diagnostics are
 * development-only (`teardownLog`). What the build of an account that cannot be
 * cleaned throws is an error of THAT build, on the screen of the person adding
 * the account, not of the wipe.
 */

import { listNotificationDirectoryAccounts } from "anchat-notify";
import * as FileSystem from "expo-file-system/legacy";
import {
  deleteAccountProfileDirectory,
  resolveProfileDirectory,
} from "@/infrastructure/db/LocalDb";
import { teardownLog } from "@/infrastructure/logger/teardownLog";
import { mediaRootFor, outgoingRootFor } from "@/shared/mediaPaths";
import { armPendingErase, finishPendingErase, listPendingErases } from "@/shared/purgeLedger";
import { eraseAccountFiles } from "./eraseAccountFiles";

/**
 * Delete the account's database and files, and THROW when any of the three
 * directories is still there. The deletes are the ones a Forget makes (they
 * never throw); the look afterwards is what they cannot do: a refused delete
 * and a delete that happened read the same until somebody asks. A look that
 * cannot be made throws too — "could not tell" is not "gone".
 */
export async function eraseAccountDirectories(userId: string): Promise<void> {
  await deleteAccountProfileDirectory(userId);
  await eraseAccountFiles(userId);
  const survived: string[] = [];
  const named: [string, string][] = [
    ["database", resolveProfileDirectory(userId)],
    ["files", mediaRootFor(userId)],
    ["sealed uploads", outgoingRootFor(userId)],
  ];
  for (const [what, directory] of named) {
    if ((await FileSystem.getInfoAsync(directory)).exists) survived.push(what);
  }
  // The notification directory is a file and a key outside these directories: looked for by listing, and a listing that cannot be made throws
  // too — "could not tell" is not "gone".
  if ((await listNotificationDirectoryAccounts()).includes(userId)) {
    survived.push("notification directory");
  }
  if (survived.length > 0) {
    throw new Error(
      `account directories still on this device for ${userId}: ${survived.join(", ")}`,
    );
  }
}

/**
 * Record, BEFORE the wipe, that this account's directories are owed an erase.
 * Before, not after a failure: a process killed mid-wipe has no failure to
 * observe. A ledger that cannot be written does not stop the erase: it is the
 * thing being asked for.
 */
export async function armAccountErase(userId: string, now: number): Promise<void> {
  try {
    await armPendingErase(userId, now);
  } catch (err) {
    teardownLog.error("teardown.erase_arm_failed", err);
  }
}

/**
 * Erase the account's directories now if they are owed, and clear the debt when
 * they are verified gone. A no-op for an account that owes nothing. THROWS when
 * the erase cannot be finished (the debt stays): the Forget logs it, the retry
 * tries again, and an account being built again does not build.
 */
export async function settleOwedAccountErase(userId: string): Promise<void> {
  await finishPendingErase(userId, () => eraseAccountDirectories(userId));
}

/**
 * At launch and on every return to the foreground: finish the debts nobody has
 * settled — an account that was Forgotten and not added again. Each is settled
 * under the ledger lock, so it never overlaps the build of that account.
 * `teardownRunning` holds it off while a Forget is in flight: that one is
 * erasing the same directories, and its quiesced writers are not yet closed.
 */
export async function retryPendingAccountErases(teardownRunning: () => boolean): Promise<void> {
  let owed: string[];
  try {
    owed = await listPendingErases();
  } catch {
    return;
  }
  for (const userId of owed) {
    if (teardownRunning()) return;
    try {
      await settleOwedAccountErase(userId);
    } catch (err) {
      // Still owed; the next foreground tries again.
      teardownLog.warn("teardown.account_erase_retry_failed", {
        userId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
