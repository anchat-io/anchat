/**
 * Making a device wipe durable: arm, wipe, disarm — and finish later if it did
 * not.
 *
 * Separate from `walletArtifacts` on purpose. That module knows HOW to erase an
 * account and therefore reaches SeedStorage, the SDK wallet storage and the
 * Keychain; this one only knows WHEN to try again. Taking the wipe as a
 * parameter keeps the retry policy testable on its own — and this is a feature
 * whose entire value lives on a failure path, so being able to inject a failure
 * is the point, not a convenience.
 */
import { teardownLog } from "@/infrastructure/logger/teardownLog";
import {
  armPendingPurge,
  disarmPendingPurge,
  listPendingPurges,
  runIfStillPending,
} from "@/shared/purgeLedger";

type PurgeFn = (rootId: string) => Promise<void>;

/**
 * Arm the ledger, wipe, disarm.
 *
 * Armed BEFORE the wipe rather than on failure. If the process dies mid-wipe
 * there is no failure to observe, and arming afterwards would lose exactly the
 * case that leaves the most behind. The cost is that a successful wipe killed
 * before its disarm gets one redundant retry, which deletes already-deleted
 * items — strictly cheaper than permanent residue.
 *
 * NEVER throws. Callers are on a destructive path and must continue.
 *
 * Silent on every path in a shipped build (its diagnostics are development-only,
 * infrastructure/logger/teardownLog.ts). Not a preference: a visible difference between "wiped"
 * and "partly wiped" is an ORACLE — under duress it tells the person doing the
 * coercing that something was destroyed. The asymmetry would be the tell even
 * if only Settings showed it, and there is nothing the user could do with the
 * information anyway.
 */
export async function runDurablePurge(rootId: string, now: number, purge: PurgeFn): Promise<void> {
  await armPendingPurge(rootId, now);
  try {
    await purge(rootId);
  } catch (err) {
    // Left armed on purpose — this is the case the ledger exists for.
    teardownLog.warn("teardown.wallet_purge_deferred", {
      rootId,
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  await disarmPendingPurge(rootId);
}

/**
 * Finish any wipe that did not, on launch and on every return to the foreground.
 *
 * Each account is re-checked under the ledger lock immediately before its wipe,
 * so a re-import that landed first cancels it rather than losing a live seed.
 */
export async function retryPending(purge: PurgeFn): Promise<void> {
  let pending: string[];
  try {
    pending = await listPendingPurges();
  } catch {
    return;
  }
  if (pending.length === 0) return;

  for (const rootId of pending) {
    try {
      const ran = await runIfStillPending(rootId, () => purge(rootId));
      if (ran) await disarmPendingPurge(rootId);
    } catch (err) {
      // Still armed; the next foreground tries again. A device that stays
      // locked can legitimately fail this many times.
      teardownLog.warn("teardown.wallet_purge_retry_failed", {
        rootId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/**
 * An account is about to be ADDED to this device (a re-import, a new wallet from
 * words that were Forgotten) and its wipe is still owed: finish it NOW, before
 * anything of the new account is written.
 *
 * What a re-import did instead was cancel the debt (`SeedStorage.saveSeed`), to
 * protect the seed it was about to write. That kept whatever the failed wipe
 * had left — a wrap key, an anchor, a device key — alive under the new account:
 * a rollback guard refusing its first send, or a key that opens what a Forget
 * meant to bury. The seed is not at risk from running the purge first, because
 * the new account writes it AFTER: the purge deletes the old items, then the
 * import writes its own.
 *
 * Under the ledger lock, like the retry, so it never overlaps a purge running in
 * the background. THROWS when the purge cannot finish (the Keychain still
 * refusing): the account is not added over a debt that is not paid, the person
 * is told the account could not be added, and the debt stays for the retry.
 * A no-op for an account that owes nothing.
 */
export async function settlePendingPurge(rootId: string, purge: PurgeFn): Promise<void> {
  const ran = await runIfStillPending(rootId, () => purge(rootId));
  if (ran) await disarmPendingPurge(rootId);
}
