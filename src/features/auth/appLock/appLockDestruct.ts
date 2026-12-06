/**
 * appLockDestruct — the SIDE-EFFECT executor for the app-lock
 * destructive triggers. pinLock SIGNALS the action (duress / N-fails); THIS
 * module runs it. Kept separate from pinLock (crypto/state) so the destructive
 * side-effects live in one auditable place.
 *
 * NEITHER action reimplements teardown — both delegate to the SAME functions
 * Settings uses (single source of truth), so there is exactly one proven
 * quiesce-then-wipe ordering. A hand-rolled forget that skipped
 * rpc.stop()/syncEngine.stop() crashed the JS runtime against a partially-wiped
 * DB; consolidating on the shared teardown removed that whole bug class.
 *
 * Both actions end with the session cleared → the app-auth gate routes to login
 * on its own (no explicit navigation), and both show only the innocuous default
 * "Signing you out…" overlay — NO text naming the operation, so a duress wipe is
 * indistinguishable from an ordinary sign-out to anyone watching.
 *
 *  - forgetDeviceAccount → logoutAndForget({ forgetSeed: true }) — the same
 *    "Logout & Forget" the Settings screen runs. LOCAL wipe of just this account
 *    (DB + seed + caches + secure storage). Reversible via re-import.
 *
 *  - vanishEverywhere → the account.vanish ripple (same use-case Settings uses)
 *    then the local vanish. Irreversible.
 */

import {
  eraseVanishedAccountHere,
  logoutAndForget,
  vanishAccountEverywhere,
  VanishNotSentError,
  VanishRefusedError,
  type RemovalOf,
} from "@/features/settings/services/accountTeardown";
import { armPendingVanish, disarmPendingVanish, readPendingVanish } from "@/shared/pendingVanish";
import { tryGetLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { holdDuressCover } from "./appLockVisibility";
import { isVanishInProgress } from "@/shared/vanishInProgress";
import { authStore } from "@/state/stores/authStore";
import { SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";
import { forgetDeviceKey } from "@/infrastructure/auth/deviceSessionKey";

/**
 * Route to /login after the wipe. The index route's declarative redirect only
 * fires AT the index route, so a wipe triggered from inside a tab/chat needs an
 * explicit replace or the app renders the (now unauthenticated) current route.
 * Under the teardown cover it is recorded rather than sent (`navigateAfterTeardown`,
 * F2b): the tree is unmounted there, and the fresh Stack lands on /login itself.
 */
function goToLogin(): void {
  try {
    navigateAfterTeardown("/login");
  } catch (err) {
    // Non-fatal: the auth gate no longer renders the wiped account regardless;
    // the next index visit redirects. Log rather than swallow.
    teardownLog.warn("appLock.destruct_navigate_failed", { err: String(err) });
  }
}
import { navigateAfterTeardown } from "@/providers/navigateAfterTeardown";
import { sessionRecoveryController } from "@/infrastructure/auth/SessionRecoveryController";
import type { DestructAction } from "./types";
import { teardownLog } from "@/infrastructure/logger/teardownLog";

/**
 * forgetDevice — LOCAL wipe of one account on this device. Delegates to the
 * shared `logoutAndForget({ forgetSeed: true })` (the exact "Logout & Forget"
 * teardown Settings runs: quiesce every writer → wipe DB → clear seed + secure
 * storage → clearSession), so the proven ordering is used, not a second copy.
 * Reversible via re-import. The only 386-specific step is clearing the app-lock
 * secrets (PIN / duress / settings / origin) — done LAST, once the account is
 * gone (clearAppLockState.ts): an interrupted wipe reopens the account locked,
 * and the leftover lock of an erased account is removed at the next resolve.
 */
/**
 * Lock the SDK wallet as part of a destruct.
 *
 * WalletProvider outlives the session gate, so unmounting no longer
 * destroys the decrypted key material — teardown has to do it. These paths run
 * from a plain module with no hooks in scope, so the lock arrives through the
 * imperative seam the auto-unlock agent feeds. A duress wipe that left an
 * unlocked wallet in memory would defeat the entire point of the feature.
 */
function lockWalletForDestruct(): void {
  const locked = sessionRecoveryController.lockWallet();
  if (!locked) {
    // No wallet mounted (destruct fired before the provider came up). Nothing
    // decrypted is resident, so this is genuinely a no-op — but say so rather
    // than let a silent skip look like a successful lock.
    teardownLog.warn("appLock.destruct_no_wallet_to_lock", {});
  }
}

export async function forgetDeviceAccount(rootId: string, userId: string): Promise<void> {
  // A Vanish of this account is still on its way (kept for a connection): a
  // Forget now would erase the device and the pending vanish with it, and the
  // account would survive on the server — the vanish must do what it says. The vanish runs instead;
  // until it can finish, the blank a wipe starts with is held. Only a vanish
  // this device can never send lets the Forget go ahead.
  // A vanish already running (the retry, signing with no cover yet): a second
  // wipe racing it is the crash the teardown module exists to prevent. The
  // running vanish erases this device; the blank is held meanwhile.
  if (isVanishInProgress()) {
    holdDuressCover();
    teardownLog.warn("appLock.forget_deferred_to_running_vanish", {});
    return;
  }
  let pending: Awaited<ReturnType<typeof readPendingVanish>> = null;
  try {
    pending = await readPendingVanish();
  } catch (err) {
    teardownLog.error("appLock.pending_vanish_read_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  if (pending && pending.rootId === rootId && pending.userId === userId) {
    let outcome: DestructOutcome | "failed" = "failed";
    try {
      outcome = await vanishEverywhere(rootId, userId, { retry: true });
    } catch (err) {
      teardownLog.error("appLock.pending_vanish_instead_of_forget_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (outcome === "done") return;
    if (outcome !== "refused") {
      holdDuressCover();
      teardownLog.warn("appLock.forget_deferred_to_pending_vanish", {});
      return;
    }
  }
  // The app lock goes with the account, and LAST: the teardown owns that
  // (accountTeardown `clearLockWithAccount`, clearAppLockState.ts) for every
  // erase that takes the seed, so this caller carries no copy of it.
  // silent: true → blank screen, no "Signing you out…" text (duress stealth).
  await logoutAndForget({
    forgetSeed: true,
    userId,
    silent: true,
    navigate: goToLogin,
    lockWallet: lockWalletForDestruct,
  });
  teardownLog.info("appLock.forget_device_done", {});
}

/**
 * vanish — the SHARED cross-device vanish (the SAME `vanishAccountEverywhere`
 * Settings uses, identical semantics: waits up to 60s for the server-side
 * account.vanish to confirm, and does NOT wipe locally if it never confirms —
 * so peers are always purged, never orphaned). silent → blank screen, no
 * revealing text; on a confirm timeout the gate lowers back to the lock screen
 * (nothing erased) instead of surfacing an Alert.
 */
export async function vanishEverywhere(
  rootId: string,
  userId: string,
  /** The retry of a vanish that waited for a connection: cover only once it is sent. */
  opts: { retry?: boolean } = {},
): Promise<DestructOutcome> {
  // No connection → kept at once, with no attempt (a cover held for the RPC
  // queue's wait, then lowered, told a duress PIN apart). `runDestruct` then
  // holds the blank until the vanish can run.
  const infra = tryGetLocalFirstInfra();
  if (!infra || infra.rpc.getConnectionState() !== "connected") {
    await armPendingVanish({ rootId, userId, armedAt: Date.now() });
    teardownLog.warn("appLock.vanish_pending_connection", {});
    return "pending";
  }
  try {
    await vanishAccountEverywhere({
      userId,
      silent: true,
      coverAfterSigning: opts.retry === true,
      // A blank that went up stays up if the vanish cannot finish — never a
      // blank turning back into a PIN pad.
      onCoverAbandoned: holdDuressCover,
      navigate: goToLogin,
      lockWallet: lockWalletForDestruct,
      // The lock is the teardown's to clear, once the account is gone: a vanish
      // that fails or is killed part-way leaves it exactly as it was.
    });
  } catch (err) {
    if (err instanceof VanishNotSentError) {
      // Nothing left this device (no connection, most often). Vanish does
      // what it says: kept, and run by itself once the phone is online
      // (`pendingVanish`, `usePendingVanishRetry`). The lock screen is back,
      // untouched; nothing on screen says anything happened.
      await armPendingVanish({ rootId, userId, armedAt: Date.now() });
      teardownLog.warn("appLock.vanish_pending_connection", {});
      return "pending";
    }
    if (err instanceof VanishRefusedError) {
      // This device can never send it (no longer a device of its account, or
      // no keys to sign with): not kept, never retried — a different fact
      // from "no connection yet", and logged as itself.
      await disarmPendingVanish(rootId);
      teardownLog.error("appLock.vanish_refused", { error: err.message });
      return "refused";
    }
    // Signed, and not known to have landed: queued and unconfirmed, refused by
    // the server (a roster published meanwhile — `roster_version_not_head`
    // fails the row for good), or an erase that failed. The intent is KEPT: a
    // vanish is erasure, and a dead outbox row must not be where it ends. The
    // next try signs again against the head as it is then; if the first did
    // land after all, that try is refused for a missing account and the
    // signed vanish proves it.
    // Only while this account is still the one signed in. An erase that
    // failed after clearing the session has already removed the account's
    // storage (this entry with it); the purge ledger finishes what is left,
    // and an entry written now would be a record of a destruction for an
    // account that no longer exists.
    const current = authStore.getState();
    if (current.userId === userId && current.rootId === rootId) {
      await armPendingVanish({ rootId, userId, armedAt: Date.now() });
    }
    throw err;
  }
  await disarmPendingVanish(rootId);
  teardownLog.info("appLock.vanish_done", {});
  return "done";
}

/**
 * A vanish verified on this device: erase it SILENTLY — the same blank
 * cover as the duress path, no message on any screen. This device cannot tell
 * a duress vanish from a manual one (the signed statement deliberately does
 * not say), and a message on a phone someone else may be holding is exactly
 * what the duress path exists to avoid. The app lock goes with the account, last
 * (the teardown's, accountTeardown `clearLockWithAccount`).
 */
export async function eraseAfterVerifiedVanish(rootId: string, userId: string): Promise<void> {
  await eraseVanishedAccountHere({
    userId,
    // Verified together with userId: the erase looks nothing else up.
    rootId,
    silent: true,
    navigate: goToLogin,
    lockWallet: lockWalletForDestruct,
  });
  teardownLog.info("appLock.verified_vanish_erased", {});
}

/**
 * This device was removed from its account: erase it at once, with no
 * button — the seed, the local DB, the session, the wallet artifacts and the
 * account-picker entry — and land on login, as a verified vanish does. Silent:
 * a blank cover, no "Signing you out…". The one difference from a vanish is the
 * server: it no longer takes this device's word, so the teardown does not
 * self-revoke, drain the outbox, unregister push or log out there
 * (`logoutAndForget({ removed })`).
 *
 * Two sources reach here: the device's own verified roster
 * (`self_revoked_at`, DeviceRemovedGate) and the gateway refusing the session
 * as a revoked device (JwtSessionManager). The second erases on the gateway's
 * word alone — the decision (option A). The same refusal met by
 * a plain logout (its refresh, its server logout, its push DELETE) reaches the
 * erase from inside that logout (accountTeardown `escalate`), and met by a
 * sign-in it reaches `eraseAfterRefusedSignIn` below.
 *
 * The app lock goes with the account, last, and only once the teardown has
 * passed the guards that can still refuse it (the teardown's own
 * `clearLockWithAccount`): cleared first, a removal refused for an account
 * switched meanwhile would leave that account with no lock.
 *
 * The login screen says what happened, once, from memory only
 * (`removedDeviceNotice`) — shown by the teardown run itself, not here, because
 * only the run knows who joined it. A call that joined a duress Forget or a
 * vanish says nothing, and neither does a run a SILENT caller joined: the
 * person holding the phone must not learn from a removal notice that what they
 * saw was something else.
 */
export async function eraseAfterRemoval(
  rootId: string,
  userId: string,
  opts: { neverAdmitted?: true } = {},
): Promise<void> {
  // A phone refused on its way in is told it was not added, never "removed".
  await eraseRemovedAccount(rootId, userId, { rootId, ...opts });
}

/**
 * A sign-in the gateway refused as a revoked device:
 * the account is erased from this phone, and the login screen says why
 * instead of telling the person to remove it by hand.
 *
 * Nobody is signed in, so this is the removal erase of an account that is not
 * the current one: `logoutAndForget`'s `removed.signedOut` run — the same
 * teardown, minus the infra and the session that only a signed-in user has,
 * with the account's database deleted by its id. The id comes from the device
 * registry; an account the registry does not list (a recovery phrase restored
 * on a phone that never held it) has no database here, and any directory of
 * one is the launch sweep's. THROWS when the registry cannot be read: "could
 * not tell" is never "no id".
 */
export async function eraseAfterRefusedSignIn(
  rootId: string,
  address: string,
  opts: { neverAdmitted?: true } = {},
): Promise<void> {
  const known = (await SeedStorage.readDeviceAccountsStrict()).find(a => a.rootId === rootId);
  // The device key FIRST, by the address the refused sign-in signed in with. The wallet purge finds a key by the address it reads from the
  // registry or the address cache, and a seed typed in on a phone that never
  // held the account (reinstalled, or removed while signed out) has neither:
  // the key would stay until the next launch's sweep, and signing in again
  // would meet the same revoked key (the same `did`, the same refusal) instead
  // of a new device. Before anything irreversible, so a key the Keychain
  // refuses to delete leaves the account whole to be refused, and erased, again.
  await forgetDeviceKey(address);
  await eraseRemovedAccount(rootId, known?.userId ?? null, { rootId, signedOut: true, ...opts });
}

async function eraseRemovedAccount(
  rootId: string,
  userId: string | null,
  removed: RemovalOf,
): Promise<void> {
  const run = await logoutAndForget({
    forgetSeed: true,
    removed,
    userId,
    silent: true,
    navigate: goToLogin,
    lockWallet: lockWalletForDestruct,
  });
  if (run === "joined") {
    teardownLog.info("appLock.removed_erase_joined", {});
    return;
  }
  teardownLog.info("appLock.removed_device_erased", {});
}

/**
 * What a destruct came to. "done": the device is being erased. "pending": a
 * Vanish kept for want of a connection — the blank is held until it runs.
 * "refused": a Vanish this device can never send; nothing was erased and the
 * session stands, so the caller shows a wrong PIN and keeps the lock.
 */
export type DestructOutcome = "done" | "pending" | "refused";

/** Run the chosen destruct action. The single entry point the auth context calls. */
export async function runDestruct(
  action: DestructAction,
  rootId: string,
  userId: string,
): Promise<DestructOutcome> {
  if (action === "vanish") {
    let outcome: DestructOutcome;
    try {
      outcome = await vanishEverywhere(rootId, userId);
    } catch (err) {
      // Sent and not yet confirmed, or an erase that failed: still under way.
      holdDuressCover();
      throw err;
    }
    // A Vanish that cannot finish now (no connection): the screen goes blank
    // and stays blank, exactly as a Vanish that can — and the vanish runs by
    // itself once there is a connection (device
    // test). Never a PIN pad again for whoever holds the phone.
    if (outcome === "pending") holdDuressCover();
    return outcome;
  }
  await forgetDeviceAccount(rootId, userId);
  return "done";
}
