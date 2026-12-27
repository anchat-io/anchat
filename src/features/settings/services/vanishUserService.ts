/**
 * Vanish User Service
 * Handles complete user account deletion including:
 * - Database records
 * - Local caches
 * - Auth state
 */

import { eraseAccountFiles } from "./eraseAccountFiles";
import { teardownLog } from "@/infrastructure/logger/teardownLog";
import { GROUP_KEY_LIST_KEY } from "@/data/crypto/keys/groupKeyListKey";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { purgeBlocksOf } from "@/data/repositories/BlockRepository";
import { authStore } from "@/state/stores/authStore";
import { clearAllCachedAvatars } from "@/shared/avatarCache";
import persistentCache from "@/shared/persistentCache";
import {
  DEVICE_USED_TOLD_PREFIX,
  INTRO_OFFER_SEEN_PREFIX,
  PENDING_WELCOME_PREFIX,
} from "@/features/subscription/trialWelcome/pendingWelcome";
import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";
import { vanishUserMessages } from "./vanishMessagesService";
import { purgeWalletArtifactsDurable } from "./walletArtifacts";
import {
  PENDING_ERASE_KEY,
  PENDING_PURGE_KEY,
  PENDING_SELF_REVOKE_KEY,
} from "@/shared/purgeLedger";
import { PERMISSIONS_SETUP_PREFIX } from "@/features/permissions/setupMark";
import { PENDING_VANISH_KEY } from "@/shared/pendingVanish";
import { quiesceBackground, stopWriters } from "./quiesceBackground";
import type { SettleOutcome } from "@/infrastructure/infraLifetime";
import { logTeardownPhase } from "./teardownPhase";
// Imported here, not where they are used: see accountTeardown.
import { keyStore } from "@/data/crypto/keys/KeyStore";
import { clearMessageCaches } from "@/presentation/hooks/useMessages";
import { clearConversationHeaderCache } from "@/presentation/hooks/useConversation";
import {
  DEVICE_KEY_END_PREFIX,
  DEVICE_KEY_RECORD_PREFIX,
} from "@/infrastructure/auth/deviceSessionKey";

/**
 * Complete user account vanish process
 * Deletes all user data from database and local storage.
 *
 * @param userId - User ID to vanish
 * @param rootId - The account's rootId on this device, or null if it genuinely
 *   has no wallet here. Resolved by the CALLER, before `lockWallet()` — that
 *   call can clear `authStore.rootId` as a side effect, so re-resolving it in
 *   here would read state the teardown has already torn down.
 * @param writersStopped - The outcome of the teardown's own `stopWriters`, when
 *   it has already run: waited for instead of stopping the writers again.
 */
export async function vanishUserAccount(
  userId: string,
  rootId: string | null,
  writersStopped?: Promise<SettleOutcome>,
): Promise<void> {
  console.log(`[VanishUserService] Starting account vanish for user: ${userId}`);

  try {
    const infra = getLocalFirstInfra();
    // Local-first wipe: every DELETE below targets the per-device SQLite. The
    // server-side rows are removed by the account.vanish outbox op fired by
    // useSettings().vanishAccount() (see useSettingsFlow integration). This
    // service is the local cleanup half of the same flow.
    const rqliteClient = { db: infra.db };

    // The account has ended: nothing of its stack may run while its rows go
    // — no sync page written into tables being emptied, no outbox send, no socket, no
    // scheduler. Stopped FIRST, before any row is deleted (it used to come after them).
    // Bounded, and the teardown's own outcome when it has already stopped this
    // stack (`writersStopped`): a flush that outlived its budget there is not waited out a
    // second time here. Named and left at the budget (development builds only, teardownLog).
    // MUTATION: after the deletes — the sync engine writes into the tables being emptied.
    await (writersStopped ?? stopWriters(infra));
    // Every background job of the stack ended and awaited before the rows go and the wipe
    // closes the database. Its own step, so neither can skip the wipe.
    await quiesceBackground(infra, "vanish.quiesce_background_failed");

    // Row clean-up, guarded on its own: a failed DELETE used to skip
    // every step after it — the group keys, the wallet purge, the database wipe.
    // The wipe below makes these redundant; it is what must not be skipped.
    try {
      // Step 1: Vanish messages and direct conversations first
      // This includes notifying other users via PubSub.
      // includeGroupMessages=true ensures the user's group/channel attachments
      // are also forgotten (queued for unpin) before the user record is gone.
      await vanishUserMessages(userId, { includeGroupMessages: true });

      // Step 2: Delete rest of user data
      // Delete conversation participants for all conversations (including groups)
      await rqliteClient.db.execute("DELETE FROM conversation_participants WHERE user_id = ?", [
        userId,
      ]);

      // For group/channel conversations: we keep them but the user is already
      // removed from conversation_participants above.
      // Group conversations remain intact for other members.

      // Delete conversation mutes
      await rqliteClient.db.execute("DELETE FROM conversation_mutes WHERE user_id = ?", [userId]);

      // Delete user devices
      await rqliteClient.db.execute("DELETE FROM user_devices WHERE user_id = ?", [userId]);

      // Every block naming this account, standing or ended.
      await infra.db.runInTransaction(tx => purgeBlocksOf(tx, userId));
    } catch {
      // Deliberately unreported: the launch sweep finishes it.
    }

    // Persisted group keys. MUST run before the phone-store sweep
    // further down: those keys live in SecureStore under names built from
    // rootId + conversation + key version, and the ONLY index of those names is
    // `@anchat:group-key-list` in the phone store — expo-secure-store has no
    // enumeration API. Without this the keys would only be deleted by the
    // launch sweep; with it they go now. The sweep below protects that entry,
    // so a key the Keychain refuses here stays named for the launch
    // sweep instead of being stranded for the life of the install. Vanish is also the
    // duress destruct action (appLockDestruct `vanishEverywhere`), so the
    // residue would be left exactly where it matters most.
    //
    // Deliberately NOT gated on rootId: the sweep destroys the
    // index whether or not this account has a wallet on the device, so gating
    // this would strand every key in exactly the case where nothing else runs.
    // The clear is device-wide by contract, not rootId-scoped — which is also
    // why it does not live in purgeWalletArtifacts.
    try {
      await keyStore.clearPersisted();
    } catch (keyError) {
      // Continue: the account is already gone server-side, so an aborted wipe
      // strands more than a partial one.
      //
      // `clearPersisted()` absorbs its own deletion failures and resolves
      // normally, so this fires only if it throws anyway. That is deliberate
      // rather than a gap: a key the Keychain refuses stays in the
      // index, and the next launch deletes it through a sweep that asks only
      // whether an account is still on this device. Reporting a failed destruct
      // anywhere — here, or in a log that survives a release build — would tell
      // whoever compelled the wipe that it happened. The app finishes the job;
      // nothing records that it once could not — outside a development build
      // (teardownLog).
      teardownLog.warn("vanish.clear_group_keys_failed", { err: String(keyError) });
    }

    // Everything scoped to this account's rootId — seed, device-account entry,
    // SDK wallet data, address/balance caches, active-wallet pointer. Other
    // wallets on the device are untouched. Single owner, shared with the Forget
    // teardown, so a step added there is added for every path.
    if (rootId) {
      try {
        // Durable — see the Forget path. A Keychain delete refused while the
        // device is locked is retried on a later foreground.
        await purgeWalletArtifactsDurable(rootId, Date.now());
      } catch (purgeError) {
        // Continue — the account is already gone server-side, so an aborted
        // wipe strands more than a partial one. Development builds only
        // (teardownLog): Vanish is the duress destruct action.
        // The purge is durable — a refused Keychain delete is retried on a
        // later foreground.
        teardownLog.error("vanish.wallet_artifacts_survived", purgeError);
      }
    }

    // Guarded on its own, for the same reason as the row clean-up above.
    try {
      // Delete wallets
      await rqliteClient.db.execute("DELETE FROM wallets WHERE user_id = ?", [userId]);

      // Delete user settings
      await rqliteClient.db.execute("DELETE FROM user_settings WHERE user_id = ?", [userId]);

      // Delete user profile (last, since it has foreign key references)
      await rqliteClient.db.execute("DELETE FROM users WHERE user_id = ?", [userId]);
    } catch {
      // Deliberately unreported: the launch sweep finishes it.
    }

    // Local-DB wipe so a different user logging in on this same device
    // cannot inherit the vanished user's conversations, messages, pending
    // requests, or encryption keys.
    //
    // Per-account file isolation (multi-account architecture): each
    // account's SQLite lives under `profiles/{userId}/db.sqlite`. Vanish
    // = close the handle + unlink that one directory. Other accounts on
    // the same device are untouched at the filesystem level.
    //
    // Pre-fix this called `wipeAllUserData()` (DROP every table), which
    // wiped accounts B/C/D on the same device too — a multi-
    // account isolation failure.
    //
    // The writers and the stack were stopped FIRST (above, before any row was deleted).
    try {
      await infra.db.wipeAccount();
    } catch {
      // Deliberately unreported.
    }

    // Sync metadata wipe — apply-handler cursors live in local_sync_state and are
    // cleared by the next bootstrap. Nothing to do here in the local-first
    // architecture.

    // Clear the phone store — but preserve OTHER wallets' data
    // Only remove keys that are NOT prefixed with wallet_ (those belong to other accounts)
    // and NOT device-level account registry
    // Guarded on its own, like every step here: a throw would skip the file
    // erase and the session clear below, and surface as a failed vanish.
    try {
      const asyncKeys = await phoneStorage.getAllKeys();
      const protectedPrefixes = [
        "wallet_", // SDK data for ALL wallets (per-rootId namespaced)
        "anchat-device-accounts-v5", // Device account registry of older builds (migrated on read)
        "anchat-device-attributes-v1", // What the account list shows, by root id
        "anchat-seed-v5_", // Seeds (per-rootId)
        "anchat-confirmed-v5_", // Confirmation flags
        "anchat-fingerprint-v5_", // Fingerprints
        "anchat-wallet-list-v5", // Wallet registry
        "anchat-active-wallet-v5", // Active wallet
        PENDING_PURGE_KEY, // Unfinished wipes — deleting this drops the retry silently
        PENDING_ERASE_KEY, // Directories still owed an erase — the same
        PENDING_SELF_REVOKE_KEY, // Signed removals a Forget of another account owes its roster
        PENDING_VANISH_KEY, // A Vanish waiting for a connection — removed by rootId with the account
        // Other accounts' "Set up your phone" marks — this account's went with
        // purgeWalletArtifacts.
        PERMISSIONS_SETUP_PREFIX,
        // The Keychain items clearPersisted could not delete, for the launch sweep
        // to finish — the only index of them.
        GROUP_KEY_LIST_KEY,
        // Other accounts' sends in flight — this account's list went with
        // purgeWalletArtifacts (pendingTxStore.forget).
        "@anchat:pending-txs:v2:",
        // Each account's record of the gateway key it made: removed
        // with its key (forgetDeviceKey). Swept here, an account whose device is
        // not made yet would have to make its key again.
        DEVICE_KEY_RECORD_PREFIX,
        // Its retirement of a key no identity may take:
        // swept, a key whose gateway session ended would sign in again as a
        // revoked device, and one whose end is owed would be retired afresh.
        DEVICE_KEY_END_PREFIX,
        // Other accounts' unseen trial welcomes and told marks — this
        // account's went with purgeWalletArtifacts.
        PENDING_WELCOME_PREFIX,
        DEVICE_USED_TOLD_PREFIX,
        INTRO_OFFER_SEEN_PREFIX,
      ];
      const keysToRemove = asyncKeys.filter(
        key => !protectedPrefixes.some(prefix => key.startsWith(prefix)),
      );
      if (keysToRemove.length > 0) {
        await phoneStorage.multiRemove(keysToRemove);
      }
      // The removed rows' earlier images leave the store's log too.
      await phoneStorage.compact();
    } catch {
      // Deliberately unreported.
    }

    // Clear persistent file cache
    try {
      await persistentCache.clearAll();
    } catch {
      // Deliberately unreported; eraseAccountFiles below and the
      // launch sweep remove the files themselves.
    }

    // Clear avatar cache
    try {
      await clearAllCachedAvatars();
    } catch {
      // Deliberately unreported.
    }

    // Every file the account wrote — decrypted attachments, voice memos,
    // thumbnails, previews — the pickers' copies and the image cache.
    // Never throws; the launch sweep finishes what it cannot.
    await eraseAccountFiles(userId);

    // Clear the in-memory message + header caches (decrypted plaintext +
    // conversation snapshots). These are JS-runtime singletons that survive the
    // post-vanish router.replace("/login") — without an explicit clear, the
    // vanished account's plaintext would linger into the next same-session login.
    clearMessageCaches();
    clearConversationHeaderCache();

    // Step 4: Clear auth state
    logTeardownPhase("vanish", "session_clear");
    try {
      await authStore.clearSession();
    } catch {
      // Deliberately unreported.
    }
  } catch (error) {
    console.error("[VanishUserService] Error during account vanish:", error);
    throw new Error(
      `Failed to vanish account: ${error instanceof Error ? error.message : "Unknown error"}`,
    );
  }
}
