/**
 * accountTeardown — the SINGLE source of truth for tearing down one account on
 * this device. Both the Settings "Logout" / "Logout & Forget" flow AND the
 * App-Lock destruct (duress / failed-attempts wipe) call
 * `logoutAndForget` here so there is exactly ONE teardown ordering, not two.
 *
 * The ordering is load-bearing and device-verified (see the inline comments):
 * every writer (rpc, outboxFlusher, syncEngine) MUST be quiesced BEFORE the
 * local DB is wiped, or SyncEngine apply handlers fire against a partially-wiped
 * DB and crash the JS runtime ("logout crashes to homescreen" bug class). A
 * hand-rolled wipe that skipped `rpc.stop()` + `syncEngine.stop()` was exactly
 * the App-Lock destruct crash — hence this consolidation.
 *
 * Pure logic (no React). The only UI-layer concerns are injected: `lockWallet`
 * (the SDK wallet lock, a hook value in Settings), `navigate` (explicit route
 * after teardown — omitted by the destruct path, which lets the auth gate route
 * to /login on its own once the session is cleared), and `onStatus` (the
 * Settings screen's local status text — omitted by the destruct path so nothing
 * on screen reveals the wipe).
 */

import { eraseNotificationDirectory } from "anchat-notify";
import { eraseCallDeclinesOf } from "@/calling/native/callDeclineLedger";
import { erasePhoneRecordsOf } from "@/infrastructure/notify/phoneRecords";
import { clearNtfyMessageNotifications } from "anchat-ntfy";
import * as Notifications from "expo-notifications";
import { Platform } from "react-native";
import { dismissErasedAccountNotifications } from "@/services/erasedChatNotifications";
import { dismissLocalNotices } from "@/services/localNotification";
import { eraseAccountFiles } from "./eraseAccountFiles";
import { eraseOwedOwnCopies } from "@/data/attachments/owedOwnCopies";
import { forgetAllSendCapsules } from "@/shared/sendCapsules";
import { erasePresealedUploads } from "@/shared/presealedMemos";
import { armAccountErase, settleOwedAccountErase } from "./owedAccountErase";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { clearCallStoreForAccountChange } from "@/calling/state/callStore";
import { authStore } from "@/state/stores/authStore";
import { getConnectionLayer } from "@/infrastructure/sync/connection";
import { vanishUserAccount } from "./vanishUserService";
import { purgeWalletArtifactsDurable } from "./walletArtifacts";
import {
  takeBackVanish,
  vanishAccount as vanishAccountUseCase,
  type VanishTakeBack,
} from "@/core/use-cases/settings";
import { DepositJobRepository } from "@/data/repositories/DepositJobRepository";
import type { SqlArg } from "@/infrastructure/db/types";
import { groupFlowsOf } from "@/core/use-cases/groups/groupFlowsRuntime";
import { leaveGroupsBeforeVanish } from "@/core/use-cases/groups/vanishProof";
import { toBase64 } from "@/data/crypto/utils/encoding";
import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";
import { armPendingPurge } from "@/shared/purgeLedger";
import { keptBySignOut } from "./logoutKeptStorage";
import { whileVanishing } from "@/shared/vanishInProgress";
import { revokeThisDeviceBeforeForget } from "./forgetSelfRevoke";
import { markAccountEnded } from "@/infrastructure/account/accountEnded";
import {
  clearUnconfirmedVanish,
  recordUnconfirmedVanish,
} from "@/data/repositories/vanishUnconfirmed";
import { admissionHoldOf } from "./teardownStanding";
import { teardownLog } from "@/infrastructure/logger/teardownLog";
import { logger } from "@/infrastructure/logger";
import { farewellPresence, reopenPresence } from "@/shared/presenceSender";
// Static: a teardown imports nothing at the moment it runs.
import { judgeRefusalForAccount } from "@/infrastructure/auth/gatewayRevocationLive";
import { isDeviceRevokedRefusal } from "@/auth/signInFailure";
import { removedDeviceNotice } from "@/state/stores/removedDeviceNotice";
import { clearAllAppLockState } from "@/features/auth/appLock/clearAppLockState";
import { TeardownInFlightError } from "@/shared/teardownInFlightError";
import { quiesceBackground, stopWriters } from "./quiesceBackground";
import {
  logTeardownPhase,
  logTeardownStart,
  teardownKindOf,
  type TeardownPhase,
} from "./teardownPhase";
// Every module a teardown reaches is imported here, not at the moment it is
// needed. A dynamic import is a fetch from the bundler in a
// development build: a teardown that waits on one waits on the network. None of
// these imports a cycle back to this file (checked per module), and Metro's
// inline requires keep their evaluation until first use, so the release boot
// pays nothing.
import { keyStore } from "@/data/crypto/keys/KeyStore";
import { clearMessageCaches } from "@/presentation/hooks/useMessages";
import { clearConversationHeaderCache } from "@/presentation/hooks/useConversation";
import { endCallsForAccountTeardown, endLiveCallKeepManager } from "@/calling/managers/CallManager";
import { getJwtSessionManager } from "@/infrastructure/auth";
import { leavePushTopics } from "@/infrastructure/notify/pushTopicRuntime";
import { cancelLapseWarnings } from "./lapseWarnings";
import { deleteAccountProfileDirectory } from "@/infrastructure/db/LocalDb";
import persistentCache from "@/shared/persistentCache";
import { clearAllCachedAvatars } from "@/shared/avatarCache";
import { getSelfAccountPublicKey, signOwnRenewal } from "@/data/crypto/v2/selfAccountIdentity";
import { reviewOwnRoster } from "@/core/use-cases/deviceIdentity/reviewOwnRoster";
import { loadThisDeviceCosigner } from "@/core/use-cases/deviceIdentity/ownRosterChange";
import { getWrapKey } from "@/data/crypto/v2/secretStore";
import { confirmAccountVanished } from "@/core/use-cases/deviceIdentity/confirmAccountVanished";
import { confirmVanishLanded, vanishConfirmWindowMs } from "./vanishConfirm";

/**
 * What a removal erase is for: the account, whether it is signed in, and whether the phone was
 * ever a device of it — a phone refused on its way in (a stopped recovery, a denied
 * join) is told it was not added, never that its recovery phrase may be in someone else's hands.
 */
export interface RemovalOf {
  rootId: string;
  signedOut?: true;
  neverAdmitted?: true;
}

export interface LogoutForgetOptions {
  /** true = "Logout & Forget" (wipe local DB + seed + secure storage);
   *  false = plain logout (keep data for fast same-account re-login). */
  forgetSeed: boolean;
  /** The active account's userId (wipe scope + profile-dir skip). */
  userId: string | null;
  /** SDK wallet lock. Settings passes useWallet().lock; the destruct path
   *  omits it (the seed is cleared anyway). */
  // REQUIRED. The SDK Wallet used to live inside AuthProvider, so logout
  // unmounted it and that unmount was the de-facto backstop that destroyed the
  // decrypted key material. WalletProvider now outlives the session gate, so an omitted lockWallet would leave an UNLOCKED wallet in
  // memory after a logout or a destruct wipe. The type enforces what the
  // process depends on — making it required is what surfaced that the duress
  // destruct path passed no lock at all.
  lockWallet: () => void;
  /** Explicit navigation after teardown. When omitted, the auth gate routes to
   *  /login on its own once authStore.clearSession() flips to unauthenticated. */
  navigate?: () => void;
  /** Settings-screen status text. Omitted by the destruct path so nothing on
   *  screen names the operation (a duress wipe must look like an ordinary
   *  sign-out — the global overlay shows only the innocuous "Signing you out…"). */
  onStatus?: (msg: string) => void;
  /** Render a BLANK screen instead of the "Signing you out…" overlay (duress —
   *  the wipe must not announce itself). */
  silent?: boolean;
  /**
   * This device is ALREADY removed from its account: its own roster
   * records it, or the gateway refused it as a revoked device. The same
   * teardown, in the same order, minus the steps that only talk to a server
   * that no longer takes this device's word — the roster self-revoke (it is
   * revoked), the outbox drain (every write is refused), the push unregister
   * (the server dropped those rows) and the server logout (the session is
   * revoked) — and the JWT refresh that served them. Each skip is logged as
   * `teardown.removed_skip`, never as a failure. Requires `forgetSeed`.
   *
   * `rootId` is the account the removal was established for, together with
   * `userId`: both must still be the signed-in account when the teardown
   * starts, or it is refused.
   *
   * `signedOut`: the account is NOT the signed-in one — nobody is. A signed-out
   * phone keeps the seed of a plain-logged-out account for the account picker,
   * and a sign-in of it can be refused as a revoked device. There is no infra
   * (it exists only for a signed-in user), no session and no live writer, so
   * the steps that act through them have nothing to act on, and the account's
   * database is deleted by its id instead of through the infra
   * (`deleteAccountProfileDirectory`). Everything else is the same teardown.
   * Refused when anyone is signed in, or another root is named — this erases
   * the account `rootId` names and no other. `userId` may be null: a recovery
   * phrase restored on a phone that never held the account has no registry
   * entry, so no database to name; the launch sweep removes any directory of an
   * account the registry does not list.
   */
  removed?: RemovalOf;
  /**
   * The account this Forget is for, named by the flow that put it on the phone
   * (a link's import), never read from the auth store, which a
   * failure part-way through an import may never have reached. Requires
   * `forgetSeed`. Refused when ANOTHER account is signed in; with nobody signed
   * in it erases `rootId` and no other (the steps that act through a session or
   * an infra have nothing to act on, as for a signed-out removal).
   */
  forAccount?: { rootId: string };
  /**
   * Run once the teardown is COMMITTED — after the guards that can refuse it,
   * before anything is stopped or wiped. The app-lock secrets are cleared
   * here (as the vanish erase does with its own `beforeErase`): cleared
   * earlier, a teardown refused for an account switched meanwhile would leave
   * the account open with no lock. A failure is reported and the teardown goes
   * on — the seed must go.
   */
  beforeErase?: () => Promise<void>;
}

/**
 * What a `logoutAndForget` call came to. "ran": this call performed the
 * teardown. "joined": another teardown of the same account was already
 * running, and this call waited for it. The caller that acts on the outcome
 * (the notice a removed device leaves on the login screen) must tell them
 * apart.
 */
export type TeardownRun = "ran" | "joined";

/**
 * Clear caches + the phone store (preserving wallet SDK data) + in-memory message
 * caches + SYNCED outbox rows. Shared by plain logout and Forget.
 */
export async function clearAllCaches(): Promise<void> {
  try {
    // Clear group keys from SecureStore (moved from AsyncStorage for security)
    try {
      await keyStore.clearPersisted();
    } catch (error) {
      console.warn("[Teardown] Could not clear KeyStore:", error);
    }

    // Clear the phone store BUT preserve what a sign-out keeps (`logoutKeptStorage`).
    const allKeys = await phoneStorage.getAllKeys();
    const keysToRemove = allKeys.filter(key => !keptBySignOut(key));
    if (keysToRemove.length > 0) {
      await phoneStorage.multiRemove(keysToRemove);
    }

    // The outbox is NOT pruned here. This used to delete every SYNCED
    // row at each logout, which took the parent of a child still waiting
    // (PARENT_MISSING at the next login), the genesis publish the device
    // admission still reads, and the rows a reconcile asks about for the
    // retention window — all by a statement that knew none of them. The boot
    // prune (`OutboxFlusher.start` → `pruneSynced`) is the one place SYNCED rows
    // are removed. Un-synced (PENDING / INFLIGHT) and FAILED durable writes are
    // PRESERVED for this account's next login rather than destroyed (an
    // accepted group invite whose accept op had not flushed was wiped, leaving
    // the server stuck at PENDING); each account has its own SQLite file, so a
    // re-login as a DIFFERENT user never sees them.

    // Clear the in-memory message caches (decrypted plaintext + warm window
    // cache). These are JS-runtime singletons that survive infra shutdown, so
    // they MUST be cleared here or one account's plaintext lingers into the
    // next account's session.
    clearMessageCaches();
    clearConversationHeaderCache();
    // (The group-info room strip is cleared by clearMessageCaches above. A
    // chat's sender rows ride on its messages, so the warm window cache cleared
    // there holds them: there is no store of senders of its own.)

    // Last, so a failure here clears everything above all the same: the rows the sweep
    // removed leave the phone store's log too.
    await phoneStorage.compact();
  } catch (error) {
    console.error("[Teardown] Error clearing caches:", error);
    throw error;
  }
}

// clearSecureStorage is GONE with it. Its only caller was the device-wide arm,
// and it was already the superseded, narrower version of what the single-account
// path does: `purgeWalletArtifacts` covers the seed, the device-account entry,
// the SDK wallet data, the caches and the active-wallet pointer, as one
// failure-isolated set that reports what survived. Leaving an
// exported wipe with no caller would have been the same defect this commit
// removes, one file over.

/**
 * End the account's live call before a teardown stops anything: the
 * CallManager is a process singleton that outlives the infra, so nothing else
 * ever ends a call whose account goes away. `keepManager`: the vanish that has
 * not committed yet — the call ends, the manager stays, so a refused or
 * unconfirmed vanish leaves the app able to take calls. A failure is reported
 * and the teardown goes on — an aborted wipe strands more than a partial one.
 */
async function endLiveCall(userId: string | null, keepManager = false): Promise<void> {
  try {
    await (keepManager ? endLiveCallKeepManager(userId) : endCallsForAccountTeardown(userId));
  } catch (err) {
    teardownLog.error("teardown.call_end_failed", err);
  }
}

// The teardown currently running, if any. Module-level on purpose: the thing it
// guards is a process-wide sequence — quiesce, wipe, clear the session — and two
// of those interleaved is the failure, whoever started them. ONE guard for every
// local wipe: a logout/forget and the erase of a vanished account
// (`eraseVanishedAccountHere`) share it, so neither can start inside the other.
// A vanish erase counts as forgetSeed — it takes the seed.
/**
 * The app lock of an account being erased could not be cleared: its PIN and
 * settings stay pointing at an account that is gone. Development builds only: the wipe path writes nothing a release build could be made to show,
 * and this one runs on every duress Forget and vanish. (It once reached a
 * release log; the stealth rule outranks it, and the pending clear is retried at
 * the next lock resolve either way, so nothing depends on the line being read.)
 */
/**
 * The erased account's posted notifications go with it (a notification left
 * standing opened a chat this phone no longer holds). This phone is pushed only for the account
 * it serves, so every posted message notification is that account's. A
 * refusal is said (teardownLog, silent in a shipped build like every erase) and never stops the
 * erase; a tap on one left standing lands on the chats list (`pushTapConversation.ts`).
 */
async function dismissErasedAccountNotificationsHere(): Promise<void> {
  try {
    await dismissErasedAccountNotifications({
      platform: Platform.OS,
      clearAndroid: clearNtfyMessageNotifications,
      clearIos: () => Notifications.dismissAllNotificationsAsync(),
    });
    teardownLog.info("teardown.notifications_dismissed", {});
  } catch (error) {
    teardownLog.error("teardown.notifications_not_dismissed", error);
  }
  // And every notice the app posted itself, on both platforms: on Android a "Missed call" with
  // the caller's name sits on the calls channel, which the clear above does not reach.
  // MUTATION: not called — the notice naming the caller outlives the wipe.
  await dismissLocalNotices();
}

function reportAppLockNotCleared(err: unknown): void {
  teardownLog.error("teardown.before_erase_failed", err);
}

/**
 * The app lock goes WITH the account — here, once, for every erase that takes the
 * seed (Logout & Forget, the duress Forget, a removal, the gates' erases, a
 * vanish's local erase), so no caller carries its own copy and none can forget it. Called twice by each erase:
 *   - at commit, with the account still on the device: only RECORDS that the clear
 *     is owed and leaves the lock exactly as the owner set it, so a process killed
 *     part-way reopens the account locked;
 *   - after the erase returned, with the account gone: clears for real.
 * (clearAppLockState.ts holds the rule.) A failure is reported and the erase goes
 * on: the seed must go.
 */
async function clearLockWithAccount(rootId: string | null): Promise<void> {
  if (!rootId) return;
  try {
    await clearAllAppLockState(rootId);
  } catch (err) {
    reportAppLockNotCleared(err);
  }
}

interface TeardownEntry {
  userId: string | null;
  forgetSeed: boolean;
  /**
   * The account the teardown is for, as the entry was made: a removal joins
   * only a teardown of ITS root (`userId` alone cannot tell two accounts apart
   * when it is null — a signed-out erase of an account the registry does not
   * list). Null when no account was signed in.
   */
  rootId: string | null;
  /**
   * A SILENT caller (a duress Forget, a verified-vanish erase) joined this run.
   * The run then shows no removal notice: whoever holds the phone under duress
   * must never learn from it that what they saw was a removal (appLockDestruct).
   */
  silentJoined: boolean;
  done: Promise<void>;
}
let teardownInFlight: TeardownEntry | null = null;

/** A teardown is running now (the retry of an owed erase waits for it). */
export function teardownIsRunning(): boolean {
  return teardownInFlight !== null;
}

/**
 * Log out (and optionally Forget) the active account — SINGLE-FLIGHT.
 *
 * Two teardowns were measured starting in the same millisecond, and the second
 * ran its cache wipe after the first had already cleared the session and shut
 * the infra down. It used to pass silently only because the infra shutdown
 * trailed the session flip by a React render; nothing made a teardown safe to
 * run twice at once, and nothing should have to.
 *
 * A second request JOINS the running one — same promise, same outcome — but only
 * when the running teardown already does everything that was asked. A Forget
 * cannot be answered by a plain logout that leaves the seed on the device, so a
 * conflicting request is refused out loud rather than merged into something it
 * did not ask for.
 */
export async function logoutAndForget(opts: LogoutForgetOptions): Promise<TeardownRun> {
  // A removed device is erased, never merely signed out: its seed has no use
  // and its data is the only thing left to protect.
  if (opts.removed && !opts.forgetSeed) {
    throw new Error("[Teardown] a removed device is erased: forgetSeed only");
  }
  if (opts.forAccount && (!opts.forgetSeed || opts.removed)) {
    throw new Error("[Teardown] an erase of a named account is a Forget, and not a removal");
  }
  if (teardownInFlight) {
    const running = teardownInFlight;
    // A removal is for one account: it joins the teardown of that root only.
    const named = opts.removed?.rootId ?? opts.forAccount?.rootId ?? null;
    const sameAccount = named !== null ? running.rootId === named : true;
    const covers =
      running.userId === opts.userId && sameAccount && (running.forgetSeed || !opts.forgetSeed);
    if (!covers) {
      throw new TeardownInFlightError(
        `[Teardown] a teardown is already running (forgetSeed=${running.forgetSeed}); refusing a conflicting one (forgetSeed=${opts.forgetSeed})`,
      );
    }
    if (opts.silent) running.silentJoined = true;
    teardownLog.info("logout.joined_in_flight", { forgetSeed: opts.forgetSeed });
    await running.done;
    return "joined";
  }

  // After the join above, not before: a removal that arrives in the window
  // between the running teardown clearing the session and lowering its gate
  // finds the store already empty, and must join that teardown, not be refused
  // for an account that is, by then, gone.
  if (opts.removed) {
    // What follows acts on whatever is signed in NOW (the connection, the DB,
    // the session): the account the removal was established for must be it.
    const current = authStore.getState();
    if (opts.removed.signedOut) {
      // The opposite guard: nobody may be signed in, or this would wipe the
      // connection, the infra and the session under them. The root a sign-in
      // flow already recorded (a restore) must be the one named.
      if (
        current.userId !== null ||
        (current.rootId !== null && current.rootId !== opts.removed.rootId)
      ) {
        throw new Error("[Teardown] an account is signed in: not a signed-out removal erase");
      }
    } else if (current.userId !== opts.userId || current.rootId !== opts.removed.rootId) {
      throw new Error("[Teardown] the signed-in account is not the one this removal is for");
    }
  }

  if (opts.forAccount) {
    const current = authStore.getState();
    if (current.userId !== null && current.rootId !== opts.forAccount.rootId) {
      throw new Error("[Teardown] another account is signed in: not this account's erase");
    }
  }

  const entry: TeardownEntry = {
    userId: opts.userId,
    forgetSeed: opts.forgetSeed,
    rootId: opts.removed?.rootId ?? opts.forAccount?.rootId ?? authStore.getState().rootId,
    silentJoined: false,
    done: Promise.resolve(),
  };
  teardownInFlight = entry;
  const done = runLogoutAndForget(opts, entry);
  entry.done = done;
  try {
    await done;
    // The account is gone: its lock goes now. `entry` is read AFTER the run
    // because a plain logout can become the removal erase mid-run.
    if (entry.forgetSeed) await clearLockWithAccount(entry.rootId);
  } finally {
    if (teardownInFlight === entry) teardownInFlight = null;
  }
  return "ran";
}

/**
 * Log out (and optionally Forget) the active account on this device. THE single
 * teardown. Raises the logout gate, quiesces all writers, wipes (when
 * forgetSeed), clears the session, then routes to /login (via `navigate` or the
 * auth gate). Lowers the gate on every exit path, including errors.
 *
 * On error it STILL clears the session before rethrowing, so a partial teardown
 * never strands the app inside a half-wiped, seedless account.
 */
/**
 * The sends of the account in memory: what the sends on their way keep of their plaintext
 * (`sendCapsules.ts`). Gone at the start of every teardown, before anything in it waits: none of
 * it is the next account's.
 */
function forgetSendsInMemory(): void {
  forgetAllSendCapsules();
}

/** An owed own copy's kept upload and memos' sealed uploads, with their keys. Never throws. */
async function eraseWaitingForTheVault(userId: string): Promise<void> {
  // MUTATION: kept — a duress erase leaves a send's plaintext in memory.
  forgetSendsInMemory();
  try {
    await eraseOwedOwnCopies(userId);
    await erasePresealedUploads(userId);
  } catch (error) {
    teardownLog.error("logout.owed_copies_erase_failed", error);
  }
}

async function runLogoutAndForget(opts: LogoutForgetOptions, entry: TeardownEntry): Promise<void> {
  const { userId, lockWallet, navigate, onStatus, silent, beforeErase } = opts;
  forgetSendsInMemory();
  // Both can change once, in this run: a PLAIN logout that meets the gateway's
  // word that this device was removed becomes the removal erase (`escalate`).
  let forgetSeed = opts.forgetSeed;
  let removed = opts.removed;
  let revokedMet = false;
  // A refusal met that names this phone as a removed MEMBER (any basis but "never a device").
  let memberRemovalMet = false;
  let escalated = false;

  // A teardown that takes the seed (Forget, duress, a removal, Vanish) erases what waits for the
  // vault first, before any leg that can wait on the network: an owed own copy's kept upload and
  // the sealed uploads of recorded memos, with their keys.
  if (forgetSeed && userId) await eraseWaitingForTheVault(userId);

  // A removed device skips what only a server that still takes it could answer. Returns whether to skip, and LOGS the skip once per step as what
  // it is — so call it exactly once per step.
  const recordRemovedSkip = (step: string): boolean => {
    if (!removed) return false;
    teardownLog.info("teardown.removed_skip", { step });
    return true;
  };

  // A duress wipe is silent and fast while the seed is still on the phone: the
  // goodbye can wait on a slow socket, so it is not said. Recorded as
  // what it is, like the removed device's skips.
  const recordSilentSkip = (step: string): boolean => {
    if (!silent) return false;
    teardownLog.info("teardown.silent_skip", { step });
    return true;
  };

  // Raise the logout gate BEFORE any destructive work. AuthProvider swaps the
  // whole tree for the overlay (or a blank screen when `silent`) so no
  // render-path component observes the in-flux state mid-teardown. No message →
  // the innocuous default "Signing you out…"; silent → a blank screen (duress).
  authStore.setLoggingOut(true, undefined, silent);

  // Where the run is, for the log. The kind can change once, with
  // `escalate` below, so it is read when a line is written, not captured.
  const phase = (name: TeardownPhase): void =>
    logTeardownPhase(teardownKindOf(forgetSeed, removed), name);
  logTeardownStart(teardownKindOf(forgetSeed, removed));

  try {
    // Committed: every guard that could refuse this teardown has passed.
    if (beforeErase) {
      try {
        await beforeErase();
      } catch (err) {
        reportAppLockNotCleared(err);
      }
    }
    // Committed, and the seed will go: the app lock's clear is owed (recorded
    // now, paid when the account is gone).
    if (forgetSeed) await clearLockWithAccount(entry.rootId);

    onStatus?.(forgetSeed ? "Forgetting this account…" : "Signing you out…");

    // The account's live call ends FIRST, before even the JWT refresh:
    // its end frames ride the rpc that is open right now, and its Space seat and
    // SFU leave ride the infra, which everything below stops.
    phase("call_end");
    await endLiveCall(userId);

    // A removal names its own account (a signed-out one is in no store), and so
    // does an import's erase (`forAccount`); anything else is the signed-in one.
    const rootId = removed?.rootId ?? opts.forAccount?.rootId ?? authStore.getState().rootId;

    // A device the server still holds pending — a join or a recovery in
    // progress — never registered push and has its outbox held: the
    // push delete is refused (403) and the drain only waits out its budget. Both
    // are skipped, by this device's standing, and each skip is logged as what it
    // is (`teardown.admission_skip`). The JWT refresh and the server logout
    // stay: a pending session may refresh and end itself (Orama routepolicy
    // `PendingOwnSession`), and its refresh token must not outlive the logout.
    // A standing that cannot be read is said and decides nothing: the steps run
    // as for any device, each already non-fatal.
    let heldBack: Awaited<ReturnType<typeof admissionHoldOf>> = null;
    if (!removed && userId) {
      try {
        heldBack = await admissionHoldOf(userId);
      } catch (err) {
        teardownLog.warn("teardown.standing_unread", {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    // Returns whether to skip, and logs the skip — once per step, like
    // `recordRemovedSkip`.
    const recordAdmissionSkip = (step: string): boolean => {
      if (!heldBack) return false;
      teardownLog.info("teardown.admission_skip", { step, path: heldBack });
      return true;
    };

    // A PLAIN logout that meets DEVICE_REVOKED, in any of its three server legs
    // below, is the removal erase from there on.
    // The refresh and the server logout are the legs whose DEVICE_REVOKED shape
    // Orama's auth handlers are known to emit; the push delete is wired
    // defensively on the same classifier (its own answer is not confirmed).
    // The fact is carried here by the legs' own callbacks and rejections —
    // `revokedMet` — never inferred from a log line. Decided right after each
    // leg, so a refused refresh spares the legs behind it their refusals and
    // their waits; the rest of the run reads `forgetSeed` and `removed` as set
    // here. A Forget, a duress wipe, a vanish and a removal already erase:
    // nothing is added to them.
    //
    // And a DEVICE_REVOKED is acted on only when it holds: each leg hands over the refusal it met, `noteRevoked` judges it
    // (a proof this install trusts, the account's signed roster link, its own
    // record), and `escalate` waits for the verdicts before it reads
    // `revokedMet`. One that does not hold is withheld and logged — the logout
    // goes on as a plain one.
    const judged: Promise<void>[] = [];
    const noteRevoked = (err: unknown): void => {
      judged.push(
        (async () => {
          const address = authStore.getState().walletAddress;
          if (!address) {
            logger.error("removal.met_in_logout_not_judged", undefined, { reason: "no address" });
            return;
          }
          const judgment = await judgeRefusalForAccount(err, { address, rootId, userId });
          if (judgment.act === "erase") {
            revokedMet = true;
            if (judgment.basis !== "not_a_member") memberRemovalMet = true;
          }
        })(),
      );
    };
    const escalate = async (): Promise<void> => {
      await Promise.all(judged.splice(0));
      if (!revokedMet || forgetSeed) return;
      if (!rootId || !userId) {
        logger.error("removal.met_in_logout_not_erased", undefined, { reason: "no account" });
        return;
      }
      forgetSeed = true;
      // MUTATION: `{ rootId }` alone — a phone whose recovery the account stopped is told
      // "someone else has your recovery phrase".
      removed = memberRemovalMet ? { rootId } : { rootId, neverAdmitted: true };
      escalated = true;
      // A request that arrives from here on finds a teardown that erases.
      entry.forgetSeed = true;
      entry.rootId = rootId;
      teardownLog.warn("logout.device_revoked_erasing", {});
      // An erase now: what waits for the vault goes at once, as it does at the start of one.
      await eraseWaitingForTheVault(userId);
      // The erase this became owes the app lock's clear too, like any other.
      await clearLockWithAccount(rootId);
    };

    // Ensure a FRESH JWT before the two authenticated server calls below
    // (push-device DELETE + /v1/auth/logout). A removed device makes neither,
    // and its refresh is what the gateway answers DEVICE_REVOKED — the very
    // refusal that may have started this teardown, from inside that refresh.
    //
    // Not given a budget of its own here: every request it makes is
    // bounded by the SDK's 15 s timeout, and a refresh left running past a
    // budget would finish AFTER the logout below cleared the session and write
    // the account's tokens back (`auth.refresh()` sets the JWT and rotates the
    // stored refresh token). Waiting for it is the safe direction.
    phase("server_logout");
    if (!recordRemovedSkip("jwt_refresh")) {
      try {
        await getJwtSessionManager().requestRefresh();
      } catch (err) {
        if (isDeviceRevokedRefusal(err)) noteRevoked(err);
        console.warn("[Teardown] pre-logout JWT refresh failed (non-fatal):", err);
      }
      await escalate();
    }

    // A deliberate Forget puts the group index entries still owed before the wipe (an owner who forgot its only phone minutes after creating a group came
    // back without it — the entry was owed on the phone the wipe erased). Spread over a bounded
    // window (`FORGET_FLUSH_WINDOW_MS`, 2 minutes at most), each step named on screen. Never
    // fatal: offline, refused or past its deadline, the Forget goes on — the entries left are
    // what a lost phone would have left. Not for a removal, a duress wipe (fast and silent), a
    // device the server still holds pending, or a logout that became the removal's erase.
    if (
      opts.forgetSeed &&
      !escalated &&
      !recordRemovedSkip("index_flush") &&
      !recordSilentSkip("index_flush") &&
      !recordAdmissionSkip("index_flush")
    ) {
      try {
        const flushed = await getLocalFirstInfra().groupLog.flushOwedIndex(p => {
          if (p.owed > 0) onStatus?.(`Saving your groups for recovery… (${p.put} of ${p.owed})`);
        });
        teardownLog.info("teardown.index_flush", {
          outcome: flushed.kind,
          put: flushed.put,
          owed: flushed.owed,
        });
      } catch (err) {
        teardownLog.warn("teardown.index_flush_failed", {
          err: err instanceof Error ? err.message : String(err),
        });
      }
      onStatus?.("Forgetting this account…");
    }

    // Flush pending durable writes BEFORE tearing down the connection + clearing
    // the outbox. Bounded so a stuck op can't hang teardown; whatever
    // does NOT drain is PRESERVED by clearAllCaches for the next login.
    if (!recordRemovedSkip("outbox_drain") && !recordAdmissionSkip("outbox_drain")) {
      try {
        const infra = getLocalFirstInfra();
        await infra.outboxRepo.clearBackoffForCurrentUser();
        const { drained, leftover } = await infra.outboxFlusher.flushAndWait(4000);
        teardownLog.info("logout.outbox_drained", { drained, leftover });
      } catch (err) {
        teardownLog.warn("logout.outbox_drain_failed", {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // The account says OFFLINE while its socket still works: the
    // writers stop below, and a presence update after that is rejected, leaving
    // contacts a stale ONLINE. Not for a removed device (the server refuses its
    // word) nor one held pending (it never showed online).
    if (
      userId &&
      !recordSilentSkip("presence_farewell") &&
      !recordRemovedSkip("presence_farewell") &&
      !recordAdmissionSkip("presence_farewell")
    ) {
      // No open connection: nothing to say it on, so it is skipped at once and
      // named, never waited for (a sign-out offline must not hang on it).
      if ((await farewellPresence(userId)) === "not_connected") {
        teardownLog.info("teardown.not_connected_skip", {
          step: "presence_farewell",
          reason: "not_connected",
        });
      }
    }

    // Take this device off the account's roster BEFORE its keys are destroyed: the removal is signed with the device key and the seed, which
    // the wipe below deletes. It is armed in the ledger that outlives the wipe
    // and sent once with no session; the launch and reconnection retry sends it
    // until the server answers (`owedSelfRevoke`). It no longer rides
    // the outbox, which this teardown erases and whose session the logout below
    // ends. AFTER the drain: it lands the moment it is sent, and a write still in
    // the outbox from a device already off the roster would be refused — the
    // outbox used to send it last, behind them, and this keeps that order.
    // A device the server holds pending is in no roster of its own account, so
    // it has no entry to take off: the step would fetch the roster, build a
    // link nobody needs and wait out its budget on a session the gateway may
    // already have turned away (after a cancelled recovery).
    let revokeLanded = false;
    if (
      forgetSeed &&
      rootId &&
      userId &&
      !recordRemovedSkip("self_revoke") &&
      !recordAdmissionSkip("self_revoke")
    ) {
      revokeLanded = (await revokeThisDeviceBeforeForget(rootId, userId)) === "landed";
    }
    // A removal the server took has already purged, in its own commit, this device's
    // mailbox row (the push topic it names; `oh.RevokePurgeOps`,
    // `oh.MailboxDevicePurgeOps`). The push leg below has nothing left to clear, and
    // the gateway refuses them as a removed device's ("this device was removed from your
    // account", `push.topic_clear_failed reason refused`). Skipped
    // by name, as a removed device's are; the row here is forgotten all the same.
    // Returns whether to skip, and logs the skip — once per step.
    const recordRevokedSkip = (step: string): boolean => {
      if (!revokeLanded) return false;
      teardownLog.info("teardown.revoked_skip", { step });
      return true;
    };

    // This device's mailbox row stops naming the phone's push topic: an account nobody is signed in to is never pushed to this phone (a
    // second identity on this screen, a ring nobody can answer — the rule
    // for the account plane). Under the account's session, before the logout below
    // ends it; bounded, and never fatal. A removed or still-pending device has no
    // session to clear with: its row here is forgotten all the same. Either way the
    // account's topic pair goes on the phone's delete list and is deleted with a
    // topic capability, which needs no session. Nothing
    // is registered under the account (Orama's push device table), so there is no device
    // row to delete.
    if (userId) {
      const clear =
        !recordRemovedSkip("push_topic_clear") &&
        !recordAdmissionSkip("push_topic_clear") &&
        !recordRevokedSkip("push_topic_clear");
      await leavePushTopics(userId, { clear });
    }

    // Tell the server to revoke this device's refresh tokens. Must happen BEFORE
    // we wipe the phone store / lock the wallet. Swallows network errors internally.
    // A removed device's session is revoked at the gateway: the server is not
    // told, and the session's tokens on this device are cleared all the same.
    const serverLogout = !recordRemovedSkip("server_logout");
    try {
      await getConnectionLayer().logout({
        server: serverLogout,
        onDeviceRevoked: noteRevoked,
      });
    } catch (err) {
      console.warn("[Teardown] ConnectionLayer.logout failed (non-fatal):", err);
    }
    await escalate();

    // Lock the embedded wallet (Settings passes the SDK lock; destruct omits it).
    try {
      lockWallet();
    } catch (err) {
      console.warn("[Teardown] Could not lock wallet:", err);
    }

    // The seed's purge is armed BEFORE the quiesce and the wipe, as
    // the vanish erase does (`eraseVanishedAccountOnce`). The quiesce below is
    // bounded, so a writer that outlives its budget can still be live when the
    // wipe closes the database — and a native crash there lands after the
    // persisted session is gone and before the seed is purged: a sessionless
    // account whose seed and device-account entry stay in the Keychain, which
    // the launch sweep leaves alone because the account is still listed. Armed,
    // the next launch or foreground finishes the purge (`retryPendingPurges`).
    // Chosen over purging the secrets before the wipe: that would destroy the
    // seed while the wipe, the files and the cache clears still need the
    // account named, and a wipe that then failed could no longer be told apart
    // from an account that was never erased. A ledger that cannot be written
    // does not stop the erase: it is the thing being asked for.
    if (forgetSeed && rootId) {
      try {
        await armPendingPurge(rootId, Date.now());
      } catch (err) {
        teardownLog.error("logout.purge_arm_failed", err);
      }
    }

    // Quiesce ALL writers BEFORE clearAllCaches / wipeAccount touch the local DB.
    // The rpc stop is BEGUN first and the flusher's and the engine's follow in
    // the same turn, all waited for under ONE budget (`stopWriters`):
    //   - rpc.stop() rejects every pending sync.deltas / outbox RPC with
    //     NOT_CONNECTED synchronously, so the other two drain in ms, not in
    //     30 s timeouts.
    //   - outboxFlusher.stop() stops outbox sends.
    //   - syncEngine.stop() stops apply handlers from writing to the DB.
    // They should all land before clearAllCaches and before
    // wipeAccount, else an in-flight sync.deltas response's apply handler upserts
    // into a just-truncated table and the JS runtime crashes. A stop that
    // outlives the budget is named and left (a logout that never ends is worse),
    // which is what the armed purge above is for.
    // Signed out (`removed.signedOut`): the infra exists only for a signed-in
    // user, so there is no writer to stop and nothing to read the stop from.
    phase("quiesce");
    const signedOut = removed?.signedOut === true;
    let infra: ReturnType<typeof getLocalFirstInfra> | null = null;
    if (!signedOut) {
      try {
        infra = getLocalFirstInfra();
      } catch (error) {
        teardownLog.warn("logout.quiesce_writers_failed", {
          err: error instanceof Error ? error.message : String(error),
        });
      }
      // Bounded: a stop that never settles is named and left, it does
      // not hold the logout. Never rejects, so the jobs below are always ended.
      if (infra) await stopWriters(infra);
      // The rest of what the stack runs in the background (sender-trust, the
      // retry passes, its lifetime's jobs) is ended and awaited BEFORE
      // wipeAccount closes the database; `shutdown()` runs only later. A step of
      // its own, so a writer stop that failed cannot leave the jobs running.
      if (infra) await quiesceBackground(infra, "logout.quiesce_background_failed");
    }

    // With the writers quiesced it is now safe to remove the persisted session
    // key EARLY on a Forget: if anything below is interrupted (crash / reload)
    // mid-wipe, a fresh launch must NOT restoreSession() the now-seedless account
    // into an encryption-error loop — it finds the armed purge and finishes the
    // wipe instead. In-memory state is left intact (clearSession at the end
    // handles that) so nothing tears infra down before wipeAccount.
    phase("wipe");
    if (forgetSeed) {
      await authStore.clearPersistedSession();
    }

    // The lapse warnings belong to this account on this phone.
    // Signed out, they would tell whoever signs in next to open an account that
    // is not theirs. A failure is reported, never allowed to stop the teardown.
    try {
      await cancelLapseWarnings();
    } catch (err) {
      teardownLog.warn("logout.lapse_warnings_not_cancelled", {
        err: err instanceof Error ? err.message : String(err),
      });
    }

    // Wipe in-memory call state: the next account signing
    // in on this device must not inherit this account's call state.
    try {
      await clearCallStoreForAccountChange();
    } catch (error) {
      console.warn("[Teardown] Error clearing call store:", error);
    }

    try {
      await clearAllCaches();
    } catch (error) {
      console.warn("[Teardown] Error clearing caches:", error);
    }

    // The names this account's pushes are composed from go on EVERY
    // sign-out, not only a Forget: they are personal data of an account nobody is
    // signed in to, and the directory is rewritten from the database when the
    // account is live again. Its writer was stopped by the quiesce above. A refusal
    // is said in development builds (teardownLog) and finished by the
    // launch sweep, which erases every directory but the signed-in account's.
    if (userId) {
      try {
        await eraseNotificationDirectory(userId);
      } catch (error) {
        teardownLog.error("teardown.notification_directory_not_erased", error);
      }
      // The declines its notification kept to send (Android): an account nobody is signed in to
      // sends none, and its call and deposit ids go with it. A refusal is finished by the sweep.
      try {
        await eraseCallDeclinesOf(userId);
      } catch (error) {
        teardownLog.error("teardown.call_declines_not_erased", error);
      }
      // What its rings, taps and pushes left in the phone's sealed records (Android) goes too. A
      // refusal is finished by the sweep.
      try {
        await erasePhoneRecordsOf(userId);
      } catch (error) {
        teardownLog.error("teardown.phone_records_not_erased", error);
      }
    }

    // Local-DB wipe runs ONLY on Forget (and Vanish) — NOT on plain logout.
    //
    // The account's directories are a debt from here until they are verified
    // gone: a delete the file system refuses is silent, and an account
    // added again before the launch sweep would open the half-erased database
    // as its own. Armed BEFORE the wipe, settled after the file erase below; the
    // account that is built again settles it first if it is still owed.
    if (forgetSeed && userId) await armAccountErase(userId, Date.now());
    if (forgetSeed) {
      try {
        // Per-account file isolation: each account's SQLite lives under
        // profiles/{accountId}/db.sqlite. Forget = close the handle + delete
        // that one directory; other accounts are untouched.
        if (signedOut) {
          // No infra to wipe through: the directory is deleted by the account's
          // id, closing any handle still cached for it. No id, no directory to
          // name (see `removed.signedOut`).
          if (userId) {
            await deleteAccountProfileDirectory(userId);
          }
        } else if (infra) {
          await infra.db.wipeAccount();
        } else if (userId) {
          // Signed in with no infra: the account's database refused to open
          // (`DbKeyError`, with its own screen), so nothing was ever built to
          // wipe through. The directory is deleted by the account's id, as for a
          // signed-out erase; `getLocalFirstInfra()` here only threw, and the
          // directory of the account being removed stayed on the phone.
          teardownLog.info("logout.wipe_without_infra", { userId });
          await deleteAccountProfileDirectory(userId);
        }
        teardownLog.info("logout.wipe_complete", { scope: "per_account", userId });
      } catch (error) {
        // Not thrown: an abort here skipped every step after it —
        // the seed purge included. Reported in development builds only
        // (teardownLog). The launch sweep deletes the database
        // of an account no longer on the device.
        teardownLog.error("logout.wipe_failed", error);
      }
      // MUTATION: not called — the forgotten account's notifications stay, and a tap opens
      // nothing it held.
      await dismissErasedAccountNotificationsHere();
    }

    // What waits for the vault (`owedOwnCopies.ts`, `presealedMemos.ts`): gone at every logout,
    // a plain one too; nothing pays it once the account is not open.
    if (userId) await eraseWaitingForTheVault(userId);

    // Forget also drops the file-based caches (attachments, persistent file
    // cache, avatar cache). Plain logout keeps them (content-addressed by CID).
    if (forgetSeed) {
      // Every file the account wrote, the pickers' copies and the image cache.
      // Never throws; what it cannot delete the launch sweep does.
      if (userId) await eraseAccountFiles(userId);
      try {
        await persistentCache.clearAll();
      } catch (error) {
        console.warn("[Teardown] Forget: could not clear persistentCache:", error);
      }
      try {
        await clearAllCachedAvatars();
      } catch (error) {
        console.warn("[Teardown] Forget: could not clear avatarCache:", error);
      }
      // Verified, not assumed: the deletes above never throw, so a refusal is
      // found by looking. Left owed (and silent) if any directory is
      // still there; the retry and the account's next build finish it.
      if (userId) {
        try {
          await settleOwedAccountErase(userId);
        } catch (error) {
          teardownLog.error("logout.account_erase_left_owed", error);
        }
      }
    }

    // Clear secure storage (Keychain/Keystore) if Forget was selected.
    if (forgetSeed) {
      try {
        if (rootId) {
          // Seed, device-account entry, SDK wallet data, address/balance caches
          // and the active-wallet pointer. Shared with the vanish teardown so a
          // step added in one is added for both. Group keys are not
          // here: `clearAllCaches()` above already cleared them, before its own
          // phone-store sweep could destroy their index. Throws only after
          // attempting every step; the enclosing catch logs and continues,
          // because an aborted wipe strands more than a partial one.
          //
          // Durable: the ledger is armed before the wipe and cleared after, so
          // a step the Keychain refuses while the device is locked is retried
          // on a later foreground instead of leaving the mnemonic on the device
          // forever. It never throws — the deferral is logged and
          // the ledger holds it.
          await purgeWalletArtifactsDurable(rootId, Date.now());
        }
      } catch (error) {
        // Covers the whole Forget wipe, including a purgeWalletArtifacts throw
        // whose message names the artifacts still on the device. Development
        // builds only (teardownLog): in a shipped one this line is the
        // proof a duress Forget left something behind. The pending-
        // purge ledger finishes it either way.
        teardownLog.error("teardown.forget_secure_storage_failed", error);
      }
    }

    phase("session_clear");
    await authStore.clearSession();
    await new Promise(resolve => setTimeout(resolve, 500));
    if (navigate) navigate();
    // Give the navigator / auth gate a moment to swap the route and unmount the
    // (tabs) subtree while still flagged isLoggingOut, then lower the flag.
    await new Promise(resolve => setTimeout(resolve, 50));
    authStore.setLoggingOut(false);
    // The login screen tells a removal erase, once (`removedDeviceNotice`) —
    // an explicit one and a plain logout that became one alike. Said here and
    // by no caller: only the run knows who joined it. Never when a SILENT
    // caller did (a duress Forget, a verified-vanish erase): whoever holds the
    // phone under duress must not learn from it that what they saw was a
    // removal. A caller that merely joined a run says nothing (`"joined"`).
    if (removed && !entry.silentJoined) {
      removedDeviceNotice.show(removed.neverAdmitted ? "not-admitted" : "removed");
    }
  } catch (error) {
    // An escalated run is the one erase of a device its account removed, and
    // nobody else reports its failure (its caller is a logout button): a phone
    // that may still hold the seed of an account that refused it is not
    // stealth, so it reaches a release build's log. NO notice on this path,
    // decided: the notice says the phone has been erased, which is not known
    // here. The seed may remain; the person is signed out, and the next
    // sign-in of the account is refused by the gateway as the revoked device
    // it is and erased through the signed-out path (`removed.signedOut`).
    if (escalated) logger.error("removal.escalated_erase_failed", error);
    // Ensure the session is cleared even on a partial failure, so the app never
    // strands the user inside a half-wiped, seedless account behind the gate.
    try {
      await authStore.clearSession();
    } catch {
      /* nothing else we can do */
    }
    // A teardown that failed after the goodbye and left the account signed in
    // must not leave its presence closed for good.
    if (userId && authStore.getState().userId === userId) reopenPresence(userId);
    authStore.setLoggingOut(false);
    throw error;
  }
}

export interface VanishEverywhereOptions {
  userId: string;
  /** SDK wallet lock (Settings passes useWallet().lock; destruct omits it). */
  // REQUIRED. The SDK Wallet used to live inside AuthProvider, so logout
  // unmounted it and that unmount was the de-facto backstop that destroyed the
  // decrypted key material. WalletProvider now outlives the session gate, so an omitted lockWallet would leave an UNLOCKED wallet in
  // memory after a logout or a destruct wipe. The type enforces what the
  // process depends on — making it required is what surfaced that the duress
  // destruct path passed no lock at all.
  lockWallet: () => void;
  /** Explicit navigation after teardown; omitted → the auth gate routes to /login. */
  navigate?: () => void;
  /** Settings-screen status text; omitted by the destruct path (stealth). */
  onStatus?: (msg: string) => void;
  /** Render a BLANK screen instead of "Deleting your account…" (duress). */
  silent?: boolean;
  /** How long to wait for the server-side account.vanish to confirm once the
   *  outbox may send it (default 60s), on top of the time its deadline parents
   *  (the contacts' notices, at most `VANISH_TELLS_CONTACTS_MS`) hold it back
   *  (`vanishConfirmWindowMs`). The local wipe NEVER runs unless it confirms —
   *  wiping unconfirmed would orphan the account (local gone, server intact,
   *  peers keep the ghost). This is identical for Settings and duress. */
  confirmTimeoutMs?: number;
  /**
   * Run once the erase is COMMITTED, before the wipe — never earlier. The
   * duress path clears the app lock here: cleared up front, a vanish that
   * then could not even be signed (offline) left the phone with no lock at
   * all — the owner's PIN refused, and the account open to whoever held it
   * after a restart.
   */
  beforeErase?: () => Promise<void>;
  /** Silent only: raise the blank cover once signed and queued, not before. */
  coverAfterSigning?: boolean;
  /** Silent only: called when a raised cover is given up on, before it lowers. */
  onCoverAbandoned?: () => void;
}

/**
 * The vanish was never SENT: it could not be signed or queued (no connection,
 * most often — the signature needs the roster as the server holds it now).
 * Nothing left this device and nothing was erased. A different fact from a
 * vanish that was queued and not yet confirmed — that one the outbox sends,
 * and the erase follows it on its own.
 */
export class VanishNotSentError extends Error {
  constructor(readonly cause: unknown) {
    // The cause's own words: the Settings alert shows this message as it did.
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "VanishNotSentError";
  }
}

/**
 * The vanish was signed and queued, and neither its row landed nor the signed
 * vanish could be proven from our own roster within the confirm window. Nothing
 * was erased here; the queued row stays and the outbox keeps sending it.
 */
export class VanishUnconfirmedError extends Error {
  /**
   * The queued `account.vanish` row's key: what "Close" and "Try again" take
   * back (`takeBackUnconfirmedVanish`) — left queued, it and its
   * notices would land later and erase the account with nobody asking.
   */
  readonly vanishKey: string;
  constructor(vanishKey: string) {
    super(
      "Vanish didn't confirm with the AnChat nodes — nothing was erased. Check your connection and try again.",
    );
    this.name = "VanishUnconfirmedError";
    this.vanishKey = vanishKey;
  }
}

/**
 * Take back a Settings vanish that did not confirm: the vanish row
 * and every notice queued with it that has not left this phone, in one
 * transaction (`takeBackVanish`). Never for the duress vanish, whose intent is
 * kept and retried by design (`appLockDestruct.vanishEverywhere`).
 */
export async function takeBackUnconfirmedVanish(
  vanishKey: string,
  userId?: string | null,
): Promise<VanishTakeBack> {
  const infra = getLocalFirstInfra();
  const out = await takeBackVanish(vanishKey, unconfirmedVanishDeps(infra));
  // The person closed it or tried again: the start has nothing left to settle.
  if (userId) await clearUnconfirmedVanish(infra.db, userId);
  return out;
}

/** What a take-back of an unconfirmed vanish works with (Settings, and the start's settle). */
export function unconfirmedVanishDeps(infra: ReturnType<typeof getLocalFirstInfra>) {
  return {
    db: infra.db,
    outbox: infra.outboxRepo,
    // The repository binds what its own statements carry (`SqlArg`s).
    jobs: new DepositJobRepository({
      execute: (sql, args) => infra.db.execute(sql, args as readonly SqlArg[] | undefined),
      getAllFresh: <T>(sql: string, args?: readonly unknown[]) =>
        infra.db.getAllFresh<T>(sql, args as readonly SqlArg[] | undefined),
    }),
    groupOverlays: infra.groupLogStore,
  };
}

/**
 * This device can never send a vanish: it is not a device of its account any
 * more (removed, displaced, or holding no roster), or its keys cannot sign.
 * Not "not yet" — kept apart from `VanishNotSentError`, so a duress vanish that
 * can never be sent is not retried forever.
 */
export class VanishRefusedError extends Error {
  constructor(readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "VanishRefusedError";
  }
}

/**
 * The facts that make a vanish unsendable from this device for good: no
 * account key or device identity here, or a roster this device verified that
 * says it is no longer a device of its account (removed, displaced, absent).
 * Only these are final — a lagging replica serving an older
 * roster, a refused link, a fetch error or anything unexpected may pass, and a
 * vanish is never dropped on one of those.
 */
class ThisDeviceCannotVanishError extends Error {
  constructor(reason: string) {
    super(`Only a device of this account can erase it (${reason}).`);
    this.name = "ThisDeviceCannotVanishError";
  }
}

/** Could a later try send it? Every failure but a final one says yes. */
function vanishCouldBeSentLater(err: unknown): boolean {
  return !(err instanceof ThisDeviceCannotVanishError);
}

/**
 * What a vanish is signed with: this device's `I_dev` and the version of our
 * own roster it stands in. A device that is not a member of its account has
 * nothing to sign with — and nothing to erase the account with.
 */
async function thisDeviceVanishSigner(userId: string): Promise<{
  /** The account's rootId the signature was made under — the erase uses it. */
  rootId: string;
  signer: {
    suite: number;
    deviceId: string;
    deviceSecretKey: Uint8Array;
    rosterVersion: number;
    credential: { ed25519_pub: string; x25519_pub: string; mlkem_pub: string };
  };
}> {
  const infra = getLocalFirstInfra();
  const rootId = authStore.getState().rootId;
  const identity = await infra.devicePrekeySecretRepo.findIdentity();
  if (!rootId || !identity) throw new ThisDeviceCannotVanishError("no device identity");
  // Signed against the head as it is NOW: the server requires the head's
  // version, and another device may have moved it since this one last looked.
  // Silent on purpose — the duress wipe runs through here and must show nothing.
  const accountPublicKey = await getSelfAccountPublicKey(rootId);
  if (!accountPublicKey) throw new ThisDeviceCannotVanishError("no account key");
  const review = await reviewOwnRoster(
    { userId, deviceId: identity.device_id, accountPublicKey, nowIso: new Date().toISOString() },
    {
      db: infra.db,
      ownRoster: infra.ownRosterRepo,
      rpc: infra.rpc,
      sessions: infra.ratchetSessionRepo,
      revokedIds: infra.rosterRevokedIdRepo,
      ownCredential: infra.ownDeviceCredentialRepo,
      clock: infra.serverClock,
      signRenewal: fields => signOwnRenewal(rootId, fields),
      rekeyOwed: infra.groupRekeyOwedRepo,
      activeGroupIds: () => infra.conversationRepo.listActiveGroupIdsForUser(userId),
    },
  );
  const seen = await infra.ownRosterRepo.find(userId, "fresh");
  const verdict = review.verdict.kind;
  if (verdict === "revoked" || verdict === "displaced" || verdict === "missing") {
    throw new ThisDeviceCannotVanishError(verdict);
  }
  // Lapsed with no way to revive: its signature carries no
  // authority, and never will again — the server and every device refuse it.
  if (seen?.self_lapsed_at) throw new ThisDeviceCannotVanishError("lapsed");
  if (verdict !== "current" || !seen) {
    // Not final: an older roster from a lagging replica, a link refused, no
    // record yet. The vanish stays kept and is tried again.
    throw new Error(`Could not sign the vanish yet (roster: ${verdict})`);
  }
  const cosigner = await loadThisDeviceCosigner(identity.device_id, {
    prekeySecrets: infra.devicePrekeySecretRepo,
    ownCredential: infra.ownDeviceCredentialRepo,
    wrapKey: await getWrapKey(rootId),
  });
  return {
    rootId,
    signer: {
      // The suite of the credential this device signs under.
      suite: cosigner.credential.suite,
      deviceId: identity.device_id,
      deviceSecretKey: cosigner.secretKey,
      rosterVersion: seen.roster_version,
      // The keys a contact finds this device listed by.
      credential: {
        ed25519_pub: toBase64(cosigner.credential.ed25519Pub),
        x25519_pub: toBase64(cosigner.credential.x25519Pub),
        mlkem_pub: toBase64(cosigner.credential.mlkemPub),
      },
    },
  };
}

/**
 * Is this account's vanish verified from our own roster? The proof a vanish
 * whose answer was lost landed (`vanishConfirm.ts`). Anything short of a
 * verified statement is "no" — the safe direction: nothing is erased on it.
 */
async function vanishProvenFromOwnRoster(userId: string): Promise<boolean> {
  const infra = getLocalFirstInfra();
  const rootId = authStore.getState().rootId;
  try {
    const accountPublicKey = rootId ? await getSelfAccountPublicKey(rootId) : null;
    if (!accountPublicKey) throw new Error("this account has no account key on this device");
    const check = await confirmAccountVanished(
      { userId, accountPublicKey },
      {
        rpc: infra.rpc,
        ownRoster: infra.ownRosterRepo,
        revokedIds: infra.rosterRevokedIdRepo,
        clock: infra.serverClock,
      },
    );
    if (check.kind === "vanished") return true;
    teardownLog.warn("vanish.confirm_not_proven", {
      kind: check.kind,
      reason: check.kind === "unverifiable" ? check.reason : null,
    });
    return false;
  } catch (err) {
    teardownLog.warn("vanish.confirm_proof_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/**
 * Vanish the account EVERYWHERE — the durable cross-device account.vanish ripple
 * then the local wipe. THE single vanish teardown, shared by the Settings
 * "Vanish Account" action and the App-Lock destruct. Mirrors the
 * device-verified Settings ordering: confirm the server op synced (so peers get
 * purged), THEN tear down the connection (which quiesces the writers) and wipe —
 * a wipe that races live sync apply handlers crashes the JS runtime.
 */
export function vanishAccountEverywhere(opts: VanishEverywhereOptions): Promise<void> {
  return whileVanishing(() => vanishAccountEverywhereNow(opts));
}

async function vanishAccountEverywhereNow(opts: VanishEverywhereOptions): Promise<void> {
  const { userId, lockWallet, navigate, onStatus, silent } = opts;
  const confirmTimeoutMs = opts.confirmTimeoutMs ?? 60_000;
  const infra = getLocalFirstInfra();

  // Duress: cover the screen IMMEDIATELY (blank) so the attacker never sees the
  // PIN pad linger during the confirm wait. Settings: raise the gate only AFTER
  // the confirm succeeds (so a confirm failure can surface an Alert on the
  // still-mounted settings screen with nothing torn down).
  // Lowered on failure only if raised HERE: the gate is one shared flag, and
  // a teardown already holding it (a silent erase mid-wipe) must keep it.
  //
  // `coverAfterSigning` (the retry of a vanish that waited for a connection):
  // raised only once the vanish is signed and queued. A try that still cannot
  // send it then changes nothing on screen — no blank flash on every
  // reconnect over whatever the owner is doing.
  const raiseCover = () => {
    if (!silent) return false;
    const raised = !authStore.getIsLoggingOut();
    authStore.setLoggingOut(true, undefined, true);
    return raised;
  };
  let raisedCover = opts.coverAfterSigning ? false : raiseCover();
  // Behind the cover, before the vanish is signed and goes out and its confirmation is waited
  // for: what waits for the vault, kept uploads and their keys (`eraseWaitingForTheVault`).
  await eraseWaitingForTheVault(userId);
  // A raised cover this vanish gives up on: lowered — or, for a destruct
  // (`onCoverAbandoned`), handed to a hold that keeps the screen blank, so a
  // coercer never sees a blank turn back into "Wrong PIN".
  // The teardown gate itself comes down either way: it must not
  // stand in the way of the erase a later verified vanish runs.
  const abandonCover = () => {
    opts.onCoverAbandoned?.();
    authStore.setLoggingOut(false);
  };

  onStatus?.("Vanishing your account…");

  // Enqueue the durable server-side vanish (OUTBOX ONLY — single path, no
  // direct-RPC dual-path), signed by this device: the seed alone
  // cannot erase the account. If this throws, nothing is torn down yet —
  // propagate, and lower the duress cover first, as an unconfirmed vanish
  // does below: otherwise it stays up, blank, until the app is killed — and
  // the erase of a vanish verified meanwhile waits behind it.
  let vanishKey: string;
  let heldUntil: string | null | undefined;
  let rootId: string;
  try {
    const signed = await thisDeviceVanishSigner(userId);
    rootId = signed.rootId;
    ({ idempotencyKey: vanishKey, heldUntil } = await vanishAccountUseCase(
      { userId, ...signed.signer },
      {
        db: infra.db,
        outbox: infra.outboxRepo,
        contacts: infra.relations.doors,
        groups: {
          handOverOwned: async tx => (await leaveGroupsBeforeVanish(groupFlowsOf(), tx)).outboxIds,
        },
      },
    ));
  } catch (err) {
    if (raisedCover) abandonCover();
    throw vanishCouldBeSentLater(err) ? new VanishNotSentError(err) : new VanishRefusedError(err);
  }
  if (opts.coverAfterSigning) raisedCover = raiseCover();

  // The live call ends now that the vanish is signed and queued, not after the
  // confirmation: that wait can run to 60 s, and a call must not stay up behind
  // the blank cover of a duress vanish. Not earlier: a pending vanish
  // is retried on every reconnect and a refused or unsendable one changes
  // nothing on screen, so none of those may hang up the owner's call. The
  // manager stays: this vanish may still go unconfirmed, and
  // eraseVanishedAccountOnce resets it when the erase really runs.
  await endLiveCall(userId, true);

  // Confirm the account.vanish op SPECIFICALLY landed before wiping (a blanket
  // outbox drain can hang forever on an unrelated failing op). The flusher is
  // parallel-across-conversations, so the account-level op is never blocked by
  // conversation ops. Landed = the row synced, OR — when its answer was lost
  // and the retry refused for a missing account — the signed vanish verified
  // from our own roster (`confirmVanishLanded`).
  // The window is bounded by the fact that holds the row back: its parents'
  // deadline, then the send's own time. A flat 60 s against a row held for
  // 120 s gave up on a vanish not yet allowed out.
  const deadlineMs = vanishConfirmWindowMs(heldUntil, confirmTimeoutMs, Date.now());
  teardownLog.info("vanish.confirm_wait", { deadline_ms: deadlineMs, held: !!heldUntil });
  const landed = await confirmVanishLanded({
    deadlineMs,
    flush: async () => {
      await infra.outboxFlusher.flushAndWait(0).catch(err => {
        teardownLog.warn("vanish.confirm_flush_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    },
    row: () => infra.outboxRepo.findByOpAndKey("account.vanish", vanishKey),
    proven: () => vanishProvenFromOwnRoster(userId),
  });
  const vanishSynced = landed !== "unconfirmed";
  if (!vanishSynced) {
    // Do NOT wipe — the outbox keeps the op durably and retries; the user can
    // re-vanish. Wiping now would orphan the account (local gone, server intact,
    // peers never purged). Identical for Settings and duress. If the silent gate
    // was raised early (duress), lower it so we return to the lock screen instead
    // of stranding on the blank cover; the throw surfaces an Alert on Settings.
    if (raisedCover) abandonCover();
    // A Settings vanish's panel can be killed with the app: recorded, so the next start takes
    // back what has not left before the outbox sends it. Never for duress.
    // MUTATION: not recorded — the queued vanish erases the account at a later start.
    if (!silent && userId) {
      await recordUnconfirmedVanish(infra.db, userId, vanishKey, Date.now());
    }
    throw new VanishUnconfirmedError(vanishKey);
  }

  if (landed === "proven") {
    teardownLog.warn("vanish.landed_answer_lost", {});
    // The ack was lost, the vanish proven from our own roster: the account has ended here now, before the erase begins (a SYNCED row latched it at its commit).
    markAccountEnded(userId, "vanished");
  }
  // The rootId the vanish was signed under — never looked up again after the
  // confirm wait (EraseVanishedOptions.rootId).
  try {
    await eraseVanishedAccountHere({
      userId,
      rootId,
      lockWallet,
      navigate,
      onStatus,
      silent,
      beforeErase: opts.beforeErase,
    });
  } catch (err) {
    // An erase refused before it touched anything (another teardown, another
    // account signed in) leaves the duress cover up otherwise.
    if (raisedCover) abandonCover();
    throw err;
  }
}

/**
 * The local half of a vanish: quiesce every writer, then erase this account
 * from this device — its data, its session AND its seed. A vanish is erasure.
 *
 * Two ways in. The device that vanished the account, once the server has it
 * (`vanishAccountEverywhere`). And every OTHER device of the account, once it
 * has verified the signed vanish from its own roster — silently, like
 * the duress path, with no message: a vanish says nothing on any screen.
 *
 * ONE AT A TIME, with every other local wipe (`teardownInFlight`). Both ways
 * in can fire for the same vanish (a Settings vanish whose answer was lost is
 * also verified in the background), and a logout or forget can start from the
 * app lock meanwhile; two wipes racing each other and live writers is the
 * crash the ordering below exists to prevent. A second request for
 * the SAME account joins the one running — a forget of it erases what a vanish
 * would, and a vanish erase covers a forget. Anything else is refused.
 */
export async function eraseVanishedAccountHere(opts: EraseVanishedOptions): Promise<void> {
  if (teardownInFlight) {
    const running = teardownInFlight;
    if (running.userId !== opts.userId || !running.forgetSeed) {
      throw new Error("[Teardown] another teardown is running; refusing a vanish erase over it");
    }
    // A verified-vanish erase is silent; joining a run that would show the
    // removal notice, it takes the notice away (`TeardownEntry.silentJoined`).
    if (opts.silent) running.silentJoined = true;
    teardownLog.info("vanish.erase_joined_in_flight", {});
    return running.done;
  }
  const entry: TeardownEntry = {
    userId: opts.userId,
    forgetSeed: true,
    rootId: opts.rootId,
    silentJoined: false,
    done: Promise.resolve(),
  };
  teardownInFlight = entry;
  const done = eraseVanishedAccountOnce(opts);
  entry.done = done;
  try {
    await done;
  } finally {
    if (teardownInFlight === entry) teardownInFlight = null;
  }
}

interface EraseVanishedOptions {
  userId: string;
  /**
   * The account's rootId, as the caller established it together with
   * `userId` — the one the vanish was signed under, or the one the verified
   * vanish was checked for. Never looked up here: a seed-erasing path must
   * not fall back to "the active wallet".
   */
  rootId: string;
  lockWallet: () => void;
  navigate?: () => void;
  onStatus?: (msg: string) => void;
  silent?: boolean;
  /** See `VanishEverywhereOptions.beforeErase`: runs once committed. */
  beforeErase?: () => Promise<void>;
}

async function eraseVanishedAccountOnce(opts: EraseVanishedOptions): Promise<void> {
  const { userId, lockWallet, navigate, onStatus, silent } = opts;

  // The account this erase is for must be the one signed in NOW — checked in
  // the same tick the guard is taken, before anything is touched. What
  // follows acts on whatever is current (the connection, the DB, the
  // session), so an account switched in since the caller checked would be
  // the one wiped.
  const current = authStore.getState();
  if (current.userId !== userId || current.rootId !== opts.rootId) {
    throw new Error("[Teardown] the signed-in account is not the one this erase is for");
  }
  const infra = getLocalFirstInfra();

  // Commit to teardown. Silent: a blank cover, nothing on it.
  if (silent) authStore.setLoggingOut(true, undefined, true);
  else authStore.setLoggingOut(true, "Deleting your account…");
  logTeardownStart("vanish");

  // Armed BEFORE anything that can fail: an erase that stops half-way (the
  // local wipe throwing before it reaches the seed) is finished by the purge
  // retry on the next launch or foreground — the session is cleared below,
  // so nothing else would ever come back for this seed. A ledger that cannot
  // be written does not stop the erase itself; it is logged as itself.
  try {
    await armPendingPurge(opts.rootId, Date.now());
  } catch (err) {
    teardownLog.error("vanish.purge_arm_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // Committed: the app lock's clear is owed (recorded now, paid when the account
  // is gone below). Whatever else had to wait for this runs now too. A failure
  // does not stop the erase — the account is gone on the server and the seed must
  // go — and is logged as itself.
  await clearLockWithAccount(opts.rootId);
  if (opts.beforeErase) {
    try {
      await opts.beforeErase();
    } catch (err) {
      teardownLog.error("vanish.before_erase_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  try {
    // The account's live call ends before anything is stopped: the
    // connection logout below tears down the rpc its end work rides on.
    // Idempotent after vanishAccountEverywhereNow ended it, and the floor for
    // an erase that did not come through there (a verified vanish).
    logTeardownPhase("vanish", "call_end");
    await endLiveCall(userId);
    // Its push topic row and tags go here. Nothing to clear on
    // the server: the vanish deleted the account's mailboxes with it.
    await leavePushTopics(userId, { clear: false });

    // Revoke tokens + tear down the WS/rpc. This is also the primary writer
    // quiesce for the vanish path.
    logTeardownPhase("vanish", "server_logout");
    // No goodbye: by now the account is gone on the server (this
    // device vanished it, or verified another's signed vanish), so an OFFLINE
    // would be refused. Named, like the other skips.
    teardownLog.info("teardown.vanish_skip", { step: "presence_farewell" });
    try {
      await getConnectionLayer().logout();
    } catch (err) {
      console.warn("[Teardown] vanish ConnectionLayer.logout failed (non-fatal):", err);
    }

    const rootIdForCleanup = opts.rootId;

    // Lock the embedded wallet (Settings passes the SDK lock; destruct omits it).
    try {
      lockWallet();
    } catch (err) {
      console.warn("[Teardown] vanish lockWallet failed (non-fatal):", err);
    }

    // Belt-and-suspenders: explicitly stop the app-side writers too, in case the
    // connection teardown didn't halt the sync apply loop — a wipe against live
    // apply handlers crashes the runtime.
    // Bounded like the logout's: a stop that never settles is named
    // and left, and the wipe goes on.
    logTeardownPhase("vanish", "quiesce");
    const writersStopped = stopWriters(infra);
    await writersStopped;
    // The background jobs too, before vanishUserAccount's wipe closes the
    // database: see the Forget path.
    await quiesceBackground(infra, "vanish.quiesce_background_failed");

    // Drop the persisted session early so an interrupted wipe can't re-auth a
    // seedless account on the next launch.
    logTeardownPhase("vanish", "wipe");
    await authStore.clearPersistedSession();

    onStatus?.("Erasing your data…");
    // vanishUserAccount does the full local wipe AND authStore.clearSession().
    //
    // The rootId is handed down — deliberately. It came in with
    // the call, established with `userId` before any of this ran:
    // `lockWallet()` can clear `authStore.rootId` as a side effect, so
    // resolving it inside the service would read state this teardown has
    // already torn down. One resolution, one
    // cleanup. This used to be followed by a second, inline copy of the same
    // deletions, which was not the safety net its comment claimed: it ran AFTER
    // the service's phone-store sweep had destroyed `@anchat:group-key-list`,
    // so its `clearPersisted()` could only ever find zero keys. Do not restore
    // it — add steps to purgeWalletArtifacts instead.
    await vanishUserAccount(userId, rootIdForCleanup || null, writersStopped);
    await dismissErasedAccountNotificationsHere();

    onStatus?.(silent ? "" : "Signing you out…");
    await new Promise(resolve => setTimeout(resolve, 500));
    if (navigate) navigate();
    await new Promise(resolve => setTimeout(resolve, 50));
    authStore.setLoggingOut(false);
    // The account is gone: its lock goes now.
    await clearLockWithAccount(opts.rootId);
  } catch (error) {
    // Past the confirm point we've begun tearing down — clear the session so the
    // app doesn't strand the user inside a half-wiped account behind the gate.
    try {
      await authStore.clearSession();
    } catch {
      /* nothing else we can do */
    }
    authStore.setLoggingOut(false);
    throw error;
  }
}
