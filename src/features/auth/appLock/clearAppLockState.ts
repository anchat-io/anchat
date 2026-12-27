/**
 * Every app-lock secret and config of one account, removed (on any wipe) — and
 * never BEFORE the account itself is gone.
 *
 * A module of its own so the teardown (`accountTeardown`, which owns the call —
 * once, inside every erase that takes the seed) and the lock's own resolve
 * (`BiometricAuthContext`, which finishes what was left) share one rule.
 *
 * ── WHY THE LOCK IS THE LAST THING TO GO ─────────────────────────────────────
 *
 * It used to be cleared BEFORE the erase steps (the PIN, the settings, the origin
 * first; then quiesce, wipe, clear the session and the seed). A process killed in
 * between left the account still signed in and its lock already gone: it reopened
 * with NO lock. The same for an erase that failed after the clear.
 *
 * So `clearAllAppLockState` clears only once the account is GONE (not the active
 * session, not in the device registry). While it is still there, the call records
 * a pending clear and leaves the lock exactly as the owner set it. The lock is
 * then removed by whichever comes first:
 *   - the teardown's second call after its erase returned, or
 *   - `finishPendingLockClears`, which runs on every lock resolve (launch and
 *     every account change; BiometricAuthContext) and clears the pending entries
 *     whose account is by then gone, or
 *   - the watcher on the auth store, armed while a clear is pending: the
 *     teardown removes the account from the registry and THEN clears the session,
 *     so the session change is the moment the account is gone.
 * An erase that is interrupted therefore reopens LOCKED, and the leftover lock of
 * an account that did get erased is removed at the next resolve.
 *
 * The same pending list (lockPendingList.ts) also owes the delete of a PIN
 * hardware key a set superseded and could not delete (pinLock.ts): no record
 * names it, so it is deleted on the next sweep whether or not its account is here.
 *
 * "Could not tell whether the account is still here" is "still here": a registry
 * that will not read, or that was never written, never clears a lock. And a
 * pending list that cannot be read as a list keeps EVERY lock and is left as it
 * is: rewriting it would drop the other accounts' entries.
 *
 * ── NOTHING HERE SPEAKS OUTSIDE A DEVELOPMENT BUILD ──────────────────────────
 *
 * Every line goes to `teardownLog`: this runs on the duress Forget and
 * the duress vanish, and a line saying a clear was deferred or failed is what the
 * person doing the coercing must not be able to read.
 */

import { SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";
import { authStore } from "@/state/stores/authStore";
import { teardownLog } from "@/infrastructure/logger/teardownLog";
import { clearPin, removeSupersededPinKey } from "./pinLock";
import { clearAppLockSettings } from "./appLockSettings";
import { clearAuthOrigin } from "./authOrigin";
import {
  isPinKeyEntry,
  pendingAccounts,
  readPending,
  serial,
  updatePending,
  type Pending,
  type PendingEntry,
} from "./lockPendingList";

// While a clear is pending, the end of the erase is the session being cleared:
// watch for it and finish the pending clears then. Disarms itself once none is left.
let unwatch: (() => void) | null = null;
function watchForAccountGone(): void {
  if (unwatch) return;
  unwatch = authStore.subscribe(() => {
    void finishPendingLockClears().then(async () => {
      try {
        const pending = await serial(readPending);
        if (pending.kind === "ok" && pendingAccounts(pending.list).length === 0) {
          unwatch?.();
          unwatch = null;
        }
      } catch (err) {
        teardownLog.error("appLock.pending_clear_watch_failed", err);
      }
    });
  });
}

/**
 * Is this account still on the device (signed in, or registered)? Unknown is
 * "still here": a registry that cannot be read, or that was never written (an
 * absent registry lists nobody, which says nothing about this account).
 */
async function accountPresent(rootId: string): Promise<boolean> {
  if (authStore.getState().rootId === rootId) return true;
  try {
    // This root alone, by its ids: no account's names are opened.
    // MUTATION: the named list read here — every erase opens every account's names, twice.
    const registered = await SeedStorage.isDeviceAccountIfWritten(rootId);
    if (registered === null) {
      teardownLog.warn("appLock.account_presence_unknown", { why: "registry_absent" });
      return true;
    }
    return registered;
  } catch (err) {
    teardownLog.error("appLock.account_presence_unknown", err);
    return true;
  }
}

async function eraseLockState(rootId: string): Promise<void> {
  await clearPin(rootId); // pin + duress + their hardware keys + fail counter
  await clearAppLockSettings(rootId); // method + timing + destruct
  await clearAuthOrigin(rootId);
}

/**
 * Remove the account's lock state once the account is gone. While it is still
 * on the device the lock is left as it is and a pending clear is recorded.
 */
export async function clearAllAppLockState(rootId: string): Promise<void> {
  if (await accountPresent(rootId)) {
    const recorded = await updatePending(list =>
      list.includes(rootId) ? list : [...list, rootId],
    );
    if (recorded === "damaged") {
      // Nothing can be recorded; the lock stays, which is the safe side.
      teardownLog.error("appLock.clear_not_recorded", undefined, {});
      return;
    }
    watchForAccountGone();
    teardownLog.info("appLock.clear_deferred_until_account_gone", {});
    return;
  }
  await eraseLockState(rootId);
  await updatePending(list => list.filter(r => r !== rootId));
}

/**
 * Finish the removals left pending: every account entry whose account is gone
 * now has its lock state removed, and every superseded PIN hardware key a set
 * could not delete is deleted (pinLock.ts; whatever its account does: no record
 * names it), each ON ITS OWN — an entry that fails stays pending and the rest go
 * on. Never rejects: it runs inside the lock's resolve, and a cleanup that fails
 * leaves locks (and unused keys) in place, which is the safe side, and must not
 * turn every resolve (of every account) into an unreadable lock.
 */
export async function finishPendingLockClears(): Promise<void> {
  let pending: Pending;
  try {
    pending = await serial(readPending);
  } catch (err) {
    teardownLog.error("appLock.pending_clear_read_failed", err);
    return;
  }
  // Damaged: every lock is kept and the record is left as it is.
  if (pending.kind === "damaged" || pending.list.length === 0) return;

  const done: PendingEntry[] = [];
  for (const entry of pending.list) {
    if (isPinKeyEntry(entry)) {
      try {
        await removeSupersededPinKey(entry.pinKey);
        done.push(entry);
      } catch (err) {
        teardownLog.error("appLock.pending_pin_key_delete_failed", err);
      }
      continue;
    }
    const rootId = entry;
    try {
      if (await accountPresent(rootId)) continue;
      // Still pending right now? An import of this root may have settled it since.
      const current = await serial(readPending);
      if (current.kind !== "ok" || !current.list.includes(rootId)) continue;
      await eraseLockState(rootId);
      done.push(entry);
    } catch (err) {
      teardownLog.error("appLock.pending_clear_entry_failed", err);
    }
  }
  if (done.length === 0) return;
  try {
    // By identity for a key entry, by value for a rootId (an entry read now is
    // the same object only if nothing rewrote the list since; an equal key entry
    // read again is matched by its alias).
    await updatePending(list =>
      list.filter(e =>
        isPinKeyEntry(e)
          ? !done.some(d => isPinKeyEntry(d) && d.pinKey === e.pinKey)
          : !done.includes(e),
      ),
    );
  } catch (err) {
    teardownLog.error("appLock.pending_clear_write_failed", err);
    return;
  }
  teardownLog.info("appLock.pending_clears_finished", { count: done.length });
}

/**
 * A rootId is about to be imported or created on this device: settle any pending
 * clear for it FIRST, before the import writes anything of its own (its auth
 * origin comes first). The two cases are different facts:
 *   - the account is gone (it was erased and the lock was still owed): the stale
 *     lock state is removed now, so the re-import does not inherit the old PIN;
 *   - the account is still here (an erase that was interrupted, then the same
 *     account re-imported): the lock the owner set stays, and only the debt goes.
 * Without the entry removed, a later sweep would clear what the import writes.
 */
export async function settleLockClearBeforeImport(rootId: string): Promise<void> {
  const pending = await serial(readPending);
  if (pending.kind !== "ok" || !pending.list.includes(rootId)) return;
  if (!(await accountPresent(rootId))) await eraseLockState(rootId);
  await updatePending(list => list.filter(r => r !== rootId));
}
