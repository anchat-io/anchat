// Auth provider for session restoration
import {
  readAccountsOnDevice,
  readAccountIdsOnDevice,
  sweepFilesOfUnknownAccounts,
  sessionRestored,
  sweepNotificationDirectories,
  sweepPickerAvatarsOfUnknownAccounts,
} from "@/features/settings/services/eraseAccountFiles";
import { sweepOrphanSeeds } from "@/features/settings/services/walletArtifacts";
import { SeedStorage } from "@/data/crypto";
import { hasAccountIdentity } from "@/data/crypto/v2/accountIdentityStore";
import { keyStore } from "@/data/crypto/keys/KeyStore";
import { sweepDeviceKeysOfUnknownAccounts } from "@/infrastructure/auth/deviceSessionKey";
import { runLaunchSweeps } from "./launchSweeps";
import { getLocalFirstInfra, tryGetLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { updateProfile } from "@/core/use-cases/settings";
import { authStore } from "@/state/stores/authStore";
import { usePresenceManager } from "@/shared/hooks/usePresenceManager";
import { useInfraTick } from "@/presentation/hooks/useInfraReactivity";
import { waitForClientReady } from "@/infrastructure/sdk/client";
import {
  sessionRecoveryController,
  type RecoveryState,
} from "@/infrastructure/auth/SessionRecoveryController";
import { isKeychainLockError } from "@/shared/keychain/keychainLock";
import React, { ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useEncryptionSetup } from "./EncryptionSetupContext";
import { useBiometricAuth } from "./BiometricAuthContext";
import { useLocalFirstBootstrap } from "./useLocalFirstBootstrap";
import { useDeviceServing } from "./useDeviceServing";
import { useThisDeviceStanding } from "@/presentation/hooks/useThisDeviceStanding";
import { servesWithNoRestoreOpen } from "@/infrastructure/crypto/deviceStanding";
import { useBackgroundWarm } from "./useBackgroundWarm";
import { useDeviceRegistration } from "./useDeviceRegistration";
import { useNftTierReconciliation } from "./useNftTierReconciliation";
import { useOwnWalletAddresses } from "@/features/wallet/hooks/useOwnWalletAddresses";
import { useNftLiveReread } from "@/features/wallet/hooks/useNftLiveReread";
import { useTrialClaim } from "./useTrialClaim";
import { paymentChannel } from "@/channels/payments";
import { useDeviceAccountTierSync } from "./useDeviceAccountTierSync";
import { useDeviceAccountAvatarSync } from "./useDeviceAccountAvatarSync";
import { useCryptoV2Bootstrap } from "./useCryptoV2Bootstrap";
import { useStorageAutoCleanup } from "./useStorageAutoCleanup";
import { useAccountActivation } from "./useAccountActivation";
import { useBootFlags } from "@/shared/hooks/useBootFlags";
import { LoadingOverlay } from "@/ui";
import { SilentTeardownScreen } from "@/ui/SilentTeardownScreen";
import { authGateSurface } from "./authGateSurface";
import { AuthGateTree } from "./AuthGateTree";
import { applyTeardownTarget } from "./navigateAfterTeardown";
import { DatabaseRefusedScreen } from "./DatabaseRefusedScreen";
import { useLinkArrival } from "@/features/deviceLink/linkArrival";
import { GateArrivalScreen, GateLoadingScreen, InfraFailedScreen } from "./AuthGateWaitScreens";
import { useNetworkStatus } from "@/infrastructure/sync/connection/useNetworkStatus";
import { logger } from "@/infrastructure/logger";
import { STUB_PROFILE_STATE } from "@/data/repositories/userStub";

interface AuthProviderProps {
  children: ReactNode;
}

/**
 * PHASE 1: Initialize encryption from local storage (FAST - no network needed)
 * This only loads keys from SecureStore, which is very fast (<100ms).
 *
 * CRITICAL: Encryption is MANDATORY - throws error if it fails
 */
async function initializeEncryptionLocal(userId: string): Promise<boolean> {
  const startTime = Date.now();
  try {
    console.log(`[AuthProvider] 🔄 Starting LOCAL encryption initialization for ${userId}`);

    // Get rootId from auth state
    const rootId = authStore.getState().rootId;
    if (!rootId) {
      throw new Error(`❌ ENCRYPTION REQUIRED: No rootId found in auth state for user ${userId}.`);
    }

    console.log(`[AuthProvider] 🔑 Loading encryption keys for rootId:${rootId}...`);

    // Check if seed exists for this rootId (SecureStore only)
    const hasSeed = await SeedStorage.hasSeed(rootId);
    if (!hasSeed) {
      throw new Error(
        `❌ ENCRYPTION REQUIRED: No encryption seed found for rootId:${rootId}.` +
          ` User must complete mnemonic setup.`,
      );
    }

    // What the stack signs with must be KEPT. Since at-rest layout 2
    // that is the account identity kept apart from the seed (`accountIdentityStore.ts`):
    // its public half after the first unlock, its secret sealed under the history key.
    // This boot may be a locked one (a VoIP push, a deposit wake), so neither the seed
    // nor the secret is opened here: only that both are on the device.
    if (!(await hasAccountIdentity(rootId))) {
      throw new Error(
        `❌ ENCRYPTION REQUIRED: the seed for rootId:${rootId} exists but its account identity is not kept.`,
      );
    }

    const elapsed = Date.now() - startTime;
    console.log(`[AuthProvider] ✅ LOCAL encryption ready in ${elapsed}ms for ${userId}`);
    return true;
  } catch (error) {
    console.error("[AuthProvider] ❌ Local encryption initialization failed:", error);
    throw error;
  }
}

/**
 * PHASE 2: Sync encryption keys to network (BACKGROUND - needs SDK)
 * This syncs keys to DB and initializes user groups.
 * Runs in background after SDK is ready - does NOT block UI.
 *
 * ## Cancellation contract (dual bootstrap pollution)
 *
 * Accepts a `shouldContinue` callback that is checked after every async
 * boundary. The caller passes `() => currentUserIdRef.current === userId` so
 * the sync auto-cancels the moment AuthProvider sees a userId change. Without
 * this, a sync started for user A keeps running against the new B infra after
 * an account switch, doubling sync.deltas traffic and risking A's writes
 * landing under B's JWT.
 *
 * The legacy `syncInProgress` module-level flag is removed: it was
 * incompatible with the per-userId dedup path. When A was mid-sync and B
 * arrived, the flag blocked B from starting and never retried it. Per-userId
 * cancellation supersedes the global flag — old user's sync bails, new
 * user's sync runs to completion.
 */
async function syncEncryptionToNetwork(
  userId: string,
  setFlag: (key: "encryptionDone" | "conversationsLoaded", value: boolean) => Promise<void>,
  shouldContinue: () => boolean = () => true,
): Promise<void> {
  const bailIfStale = (): boolean => {
    if (shouldContinue()) return false;
    console.log(
      `[AuthProvider] ⏭️ Network sync canceled for ${userId} — userId changed mid-flight`,
    );
    return true;
  };
  try {
    // Wait for SDK client to be ready
    const clientReady = await waitForClientReady(10000, 100);
    if (bailIfStale()) return;
    if (!clientReady) {
      console.warn("[AuthProvider] SDK client not ready after 10s, skipping network sync");
      return;
    }

    console.log(`[AuthProvider] 📡 Starting network sync for ${userId}...`);

    // Wait for the local-first infra to be bootstrapped (setLocalFirstInfra,
    // driven by useLocalFirstBootstrap). This sync fires INLINE off the
    // encryption-init path (tryInitializeEncryption), which can complete before
    // the DB is open — so without this gate every infra-dependent step below
    // (user.snapshot backfill, sync.backfill, users.reconcile) throws "infra
    // not initialized" and SILENTLY no-ops on each login/re-import, skipping
    // the very backfill a fresh device needs. Mirrors the
    // clientReady poll above.
    let infraAttempts = 0;
    while (infraAttempts < 100 && !tryGetLocalFirstInfra()) {
      await new Promise(r => setTimeout(r, 100));
      if (bailIfStale()) return;
      infraAttempts++;
    }
    if (!tryGetLocalFirstInfra()) {
      console.warn("[AuthProvider] infra not ready after 10s, skipping network sync");
      return;
    }

    if (bailIfStale()) return;

    // The account's row lands in local DB via the SyncEngine apply handler
    // (`user.created`, which carries the ids, and NO profile
    // field) on `user/<uid>/account`. Its own rows of `wallets` are the
    // wallet's derivation's (`useOwnWalletAddresses`), never these two paths'.
    // For accounts older than the events-log retention window (7d) — and for
    // any device whose local DB lost its row (vanish + re-signup, app
    // reinstall, schema migration that wiped the table) — we fall back to a
    // single `user.snapshot` RPC that returns the account's ids, `is_active`,
    // `preferences` (and wallets, not written) and writes the row locally. Skipped if the
    // row already exists.
    //
    // THE PROFILE IS NOT IN IT: name, bio and avatar are an encrypted
    // blob. The row this writes is a stub; the account's own profile comes from
    // `profile.fetch` of itself (ProfileSync), opened with the root key a
    // sibling device hands over.
    try {
      const { getLocalFirstInfra } = await import("@/infrastructure/CompositionRoot");
      if (bailIfStale()) return;
      const infra = getLocalFirstInfra();
      const local = await infra.db.get<{ user_id: string }>(
        `SELECT user_id FROM users WHERE user_id = ? LIMIT 1`,
        [userId],
      );
      if (bailIfStale()) return;
      // Only fetch a snapshot when the local row is genuinely missing
      // (re-install, vanish + re-signup on a different device, or a schema
      // wipe). A partially-populated row (mid-signup, is_active=0) MUST NOT
      // trigger one: the outbox-driven `profile.publish` fills it, and a
      // snapshot here would race with in-flight outbox writes.
      const needsSnapshot = !local;
      if (needsSnapshot) {
        const { authRpcInvoke } = await import("@/auth/authRpc");
        const snap = await authRpcInvoke<
          { user_id: string },
          {
            user?: Record<string, unknown>;
          }
        >("user.snapshot", { user_id: userId });
        if (bailIfStale()) return;
        const u = snap.user;
        if (u && typeof u.user_id === "string") {
          // `needsSnapshot` is true only when the local row is missing,
          // so ON CONFLICT here is a defensive no-op for a tiny race
          // window (e.g. a `user.created` apply landing between the
          // findById above and this INSERT). DO NOTHING on conflict
          // preserves whatever raced into the row first.
          const nowIso = new Date().toISOString();
          await infra.db.execute(
            `INSERT INTO users
              (user_id, is_active, preferences, status, profile_state, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(user_id) DO NOTHING`,
            [
              u.user_id,
              typeof u.is_active === "number" ? u.is_active : 1,
              (u.preferences as string) ?? null,
              (u.status as string) ?? "OFFLINE",
              STUB_PROFILE_STATE,
              (u.created_at as string) ?? nowIso,
              (u.updated_at as string) ?? nowIso,
            ],
          );
          // The snapshot's `wallets` are not written: the account's own rows
          // have one writer, the wallet's derivation (`recordOwnAddresses`,
          // `useOwnWalletAddresses`), on every device (note 21).
          infra.emitter.emit(`user_changed:${userId}`);
          console.log(`[AuthProvider] 📥 user.snapshot backfilled the local users row`);
        }
      }
      // The account's own profile: ask for it either way. A device that already
      // holds it gets `up_to_date`; a new one learns what the owner published.
      infra.profileSync.request([userId], "foreground");
    } catch (snapErr) {
      console.warn("[AuthProvider] user.snapshot backfill failed:", snapErr);
    }

    // Initial chat backfill — resumable + account-switch-safe. A fresh device only replays the trailing 7-day events
    // window (prune-events-log), so older conversations never materialize — the
    // "5 pending requests instead of my chats" symptom on a second device.
    // `runInitialBackfill` applies the durable current state via the same
    // idempotent upsertFromSync primitives the live sync uses (LWW on server_seq),
    // once to completion per database. Its marks are rows of the account's own
    // database: a sign-in on a kept database finds it done and runs nothing, and a
    // run cancelled by a fast account-switch (bailIfStale below) RESUMES from the
    // last applied page on the next connect instead of restarting — never marking
    // an interrupted/partial run done. Emits are coalesced so a first sign-in lands
    // the chat list in one paint, not a flash.
    try {
      if (bailIfStale()) return;
      const { getLocalFirstInfra } = await import("@/infrastructure/CompositionRoot");
      const infra = getLocalFirstInfra();
      const { runInitialBackfill } = await import("@/infrastructure/sync/backfillSnapshot");
      await runInitialBackfill(infra, userId, shouldContinue);
    } catch (bfErr) {
      // Non-fatal: live sync.deltas still fills the trailing window; the resume
      // point stays in the database so the next connect resumes the backfill.
      console.warn("[AuthProvider] initial backfill failed:", bfErr);
    }

    // Vanish "no trace" DURABLE reconcile. The account.purged fan-out
    // only reaches peers online within the 7-day events-log retention; this
    // catches any locally-known user the server has tombstoned (deleted_at)
    // whose fan-out we missed while offline, and replays the same purge (which
    // also writes the local tombstone). Runs EVERY boot and only touches the DB
    // when something actually needs erasing.
    try {
      if (bailIfStale()) return;
      const { getLocalFirstInfra } = await import("@/infrastructure/CompositionRoot");
      const infra = getLocalFirstInfra();
      const { reconcilePurgedUsers } = await import("@/infrastructure/sync/reconcilePurgedUsers");
      const purgedCount = await reconcilePurgedUsers(infra, userId);
      if (purgedCount > 0) {
        console.log(`[AuthProvider] 🧹 reconcile erased ${purgedCount} vanished user(s)`);
      }
    } catch (recErr) {
      console.warn("[AuthProvider] users.reconcile failed:", recErr);
    }

    // Drain any pending profile updates that signup steps couldn't apply
    // because infra wasn't ready at the time (display name, bio, avatar).
    // Apply them now via the use case so they hit local DB + outbox.
    try {
      const phoneStorage = (await import("@/infrastructure/phoneStore/phoneStorage")).default;
      if (bailIfStale()) return;
      const raw = await phoneStorage.getItem("@anchat_registration_pending");
      if (bailIfStale()) return;
      if (raw) {
        const parsed = JSON.parse(raw) as { pendingProfileUpdate?: Record<string, string> };
        const pending = parsed.pendingProfileUpdate;
        if (pending && Object.keys(pending).length > 0) {
          const { updateProfile } = await import("@/core/use-cases/settings");
          const { getLocalFirstInfra } = await import("@/infrastructure/CompositionRoot");
          const infra = getLocalFirstInfra();
          await updateProfile(
            { userId, changes: pending },
            { db: infra.db, userRepo: infra.userRepo, outbox: infra.outboxRepo },
          );
          console.log(
            `[AuthProvider] 📝 Flushed ${Object.keys(pending).length} pending profile updates from signup`,
          );
          // Clear the pending block (keep the rest of the registration record).
          delete parsed.pendingProfileUpdate;
          await phoneStorage.setItem("@anchat_registration_pending", JSON.stringify(parsed));
        }
      }
    } catch (drainErr) {
      console.warn("[AuthProvider] Could not flush pending profile updates:", drainErr);
    }

    // Set encryptionDone flag
    try {
      await setFlag("encryptionDone", true);
    } catch (e) {
      // Non-critical
    }

    console.log(`[AuthProvider] ✅ Network sync complete for ${userId}`);
  } catch (error) {
    console.warn("[AuthProvider] Error during network sync:", error);
    // Non-fatal - local encryption is already working
  }
}

function readAuthStatus() {
  return authStore.getState().status;
}

/**
 * AuthProvider ensures session restoration runs on every app launch
 */

/** The launch sweeps start once per process (see the effect in AuthProvider). */
let launchSweepsStarted = false;

export function AuthProvider({ children }: AuthProviderProps) {
  const [isRestoring, setIsRestoring] = useState(true);
  const [isEncryptionReady, setIsEncryptionReady] = useState(false);
  const [userId, setUserId] = useState<string | undefined>();
  // Subscribed, not read once per render: a move from `pending_encryption` to
  // `authenticated` that changed nothing else here left the loading gate open while the
  // account's stack was still being built, and the app showed under no cover (a QR link).
  const authStatus = useSyncExternalStore(authStore.subscribe, readAuthStatus, readAuthStatus);
  // A device arriving in its account keeps its arrival screen while the gate waits.
  const linkArrival = useLinkArrival();
  const net = useNetworkStatus();
  // Names this mount in the surface log: a second mount_id within one sign-in is a remount.
  const [mountId] = useState(() => Math.random().toString(36).slice(2, 10));
  // The account whose seed local encryption init has proven loads on this
  // device. The network sync below starts once it names the signed-in account
  // AND this device serves it.
  const [seedProvenFor, setSeedProvenFor] = useState<string | undefined>();
  const [isIncognito, setIsIncognito] = useState(false);
  // Bumps when the local-first infra finishes bootstrapping. AuthProvider
  // mounts BEFORE that happens, so any effect here that needs infra must
  // depend on this or it will bail once and never re-run.
  const infraTick = useInfraTick();
  // Logout lifecycle gate — see authStore.setLoggingOut() for the contract.
  // When true, the entire tree below this provider unmounts behind a
  // LoadingOverlay so no render-path component observes the half-torn-down
  // infra during the logout ceremony (DB tables in flux, useLocalFirstBootstrap
  // teardown still queued, GlobalCallOverlay holding stale CallManager refs).
  const [isLoggingOut, setIsLoggingOut] = useState<boolean>(() => authStore.getIsLoggingOut());
  useEffect(() => {
    const unsubscribe = authStore.subscribeLoggingOut(setIsLoggingOut);
    return () => {
      unsubscribe();
    };
  }, []);

  // Once per launch, before any account is chosen: delete persisted group keys
  // belonging to accounts this device no longer has.
  //
  // It runs unconditionally because that is what makes it unremarkable. The
  // case it exists for is a wipe whose Keychain deletes were refused — the
  // device was locked, and Apple gates deletes on that, not only reads — which
  // used to leave the keys that open every message in every group the user was
  // in, with the app reporting a clean wipe. But a sweep that only ran after a
  // failed wipe, or that recorded having found one, would tell whoever compelled
  // that wipe it happened. Asking a question that is equally true after an
  // ordinary logout is the whole design.
  useEffect(() => {
    // Once per process, not per mount: a provider mounted again (a second root, a
    // remount) would start the chain again under a sign-in already under way.
    // MUTATION: run per mount — a second chain deletes what a sign-up just made.
    if (launchSweepsStarted) return;
    launchSweepsStarted = true;
    // The old snapshot marks first and apart: they need no registry, so a registry that
    // cannot be read never keeps them (runLaunchSweeps).
    void runLaunchSweeps(async () => {
      // Databases and files of accounts no longer on this device — what a
      // Forget, Vanish or destruct could not finish. Every launch.
      // Both read the accounts STRICTLY (readAccountsOnDevice): a registry
      // that cannot be read stops both sweeps, never reads as "no accounts".
      // By the ids alone (readAccountIdsOnDevice): no sealed name is opened, so the
      // login screen's own read of the accounts never queues behind these.
      await sweepFilesOfUnknownAccounts(async () => (await readAccountIdsOnDevice()).userIds);
      // The notification directories: all but the signed-in account's.
        void sweepNotificationDirectories(
          () => sessionRestored(authStore),
          () => authStore.getState().userId,
        );
      // The picker's copies of avatars, named by root id.
      await sweepPickerAvatarsOfUnknownAccounts(
        async () => (await readAccountIdsOnDevice()).rootIds,
      );
      // The seeds no registered account owns and no import here is writing:
      // an import whose sign-in never landed. Launch
      // only, before anything of this run imports.
      await sweepOrphanSeeds(async () => (await readAccountIdsOnDevice()).rootIds);
      const { rootIds } = await readAccountIdsOnDevice();
      await keyStore.sweepKeysForUnknownAccounts(rootIds);
      // The device key each account's session is bound to.
      await sweepDeviceKeysOfUnknownAccounts(
        async () => (await readAccountsOnDevice()).solAddresses,
      );
    });
  }, []);
  const { setNeedsRecovery, setRecoveryUserId } = useEncryptionSetup();
  // const versionCheckResult = useVersionCheck();
  // const { flags, setFlag } = useBootFlags(userId, versionCheckResult);
  const { flags, setFlag } = useBootFlags(userId);
  const { isAuthenticated: isBiometricallyAuthenticated } = useBiometricAuth();

  // Local-first bootstrap — initializes LocalDb + Outbox + SyncEngine + RpcClient
  // when the user is authenticated. Replaces the legacy useIncomingMessageHandler
  // pubsub subscription path: SyncEngine subscribes to per-conversation topics
  // automatically and routes events through registered apply* handlers.
  //
  // `infraReady` becomes true once the LocalDb is open and migrations have run.
  // We use it below to gate the children render so screens never call
  // `getLocalFirstInfra()` before init completes.
  // `accountLive` becomes true once that user has FINISHED signup on this device
  // (authStore `authenticated`) and the infra syncs for it. Every hook below
  // that acts for the account starts on `accountLive`, never on `infraReady`:
  // during onboarding the infra already serves the signup steps' own writes,
  // but the account is unfinished and the server refuses it.
  const {
    ready: infraReady,
    live: accountLive,
    error: infraError,
  } = useLocalFirstBootstrap(userId);
  // Live AND a member of the account's roster: what only a member does
  // starts on this (`useDeviceServing`).
  const deviceServing = useDeviceServing(userId);
  const deviceStanding = useThisDeviceStanding();

  // Tracks which userIds have had `syncEncryptionToNetwork` run during this
  // session. Replaces the legacy `initialSyncCompleted` module-level boolean
  // + the 3 inline call sites that produced the dual-bootstrap pollution. Cleared on logout below. Per-component state (not module-level)
  // so a remounted AuthProvider re-runs sync, which is desirable when the
  // root provider tree itself is restarted.
  const syncedUserIdsRef = useRef<Set<string>>(new Set());

  // Latest active userId — mirrored from state into a ref so background
  // async work (network sync, key shares) can detect a user-switch via
  // closure-captured comparison without depending on React render timing.
  // The cancellation contract in `syncEncryptionToNetwork` / `syncGroupKeyShares`
  // reads this via `() => currentUserIdRef.current === capturedUserId` and
  // bails the moment they diverge. Core fix for that cross-account race.
  //
  // CRITICAL: updated SYNCHRONOUSLY during render, NOT in a useEffect. The
  // sync callback fires from inside the auth subscriber, which races render
  // commit timing — if the ref update lived in `useEffect`, the first call
  // to `shouldContinue` would observe the previous-render's value (undefined
  // on a fresh login) and immediately bail, killing the
  // user.snapshot backfill for the brand-new user.

  const currentUserIdRef = useRef<string | undefined>(userId);
  currentUserIdRef.current = userId;

  // When SessionRecoveryController unlocks the wallet after a
  // cold-boot/locked deferral (the keychain wasn't readable at restore, so
  // initializeEncryptionLocal threw KeychainLockedError and we deferred rather
  // than sending the user to re-enter their recovery phrase), re-run local
  // encryption init so decryption keys load without a manual re-login. Driven
  // by the controller reaching "live"; no-op once the key manager is initialized.
  useEffect(() => {
    const onRecoveryState = (state: RecoveryState) => {
      if (state !== "live") return;
      const uid = currentUserIdRef.current;
      if (!uid) return;
      // Idempotent: it checks that the seed loads and holds nothing.
      void initializeEncryptionLocal(uid)
        .then(ok => {
          if (ok) setIsEncryptionReady(true);
        })
        .catch(err => console.warn("[AuthProvider] post-unlock encryption re-init failed:", err));
    };
    onRecoveryState(sessionRecoveryController.getState());
    return sessionRecoveryController.subscribe(onRecoveryState);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Register this device with the gateway once the infra is up. Idempotent —
  // a stable device_id from the phone store means subsequent runs upsert.
  useDeviceRegistration({ userId, ready: deviceServing });

  // The NFT tier (VIP/PREMIUM) is the server's: each time the device starts serving
  // the account, the sign-in wallet's NFTs are read once and a reconcile is asked
  // when the set changed, else unless the server acked one within 12 hours
  // (nftHoldingsWatch.ts `bootNftTier`). Both checks wait for an arrival on this
  // device to end (`servesWithNoRestoreOpen`).
  const nftChecksReady = servesWithNoRestoreOpen(deviceServing, deviceStanding);
  useNftTierReconciliation({ userId, ready: nftChecksReady });
  // ...and read again live at the app's foreground and at an incoming Solana
  // transfer seen on any screen, so a received NFT reaches the picker and the tier
  // without a restart (nftLiveReread.ts).
  useNftLiveReread({ ready: nftChecksReady });

  // This account's addresses, as the unlocked wallet derives them, recorded as
  // its own rows of `wallets` (the one writer, every device): what the answer to
  // a contact's `wallets.want` reads (note 21).
  useOwnWalletAddresses({ userId, live: accountLive });

  // The namespace's trial, claimed once for an account that never
  // had a subscription: the server gives it to an attested session only. Only
  // where the channel says so (the APK): a store build offers the store's own
  // introductory offer instead.
  useTrialClaim({ userId, ready: deviceServing && paymentChannel.serverTrial });

  // Keep the account-picker's cached tier badge fresh. saveLastAccount snapshots
  // the tier at login, when NFT/subscription data hasn't synced yet (esp. on
  // re-import), so a paid account shows no seal on "Choose an account". This
  // re-resolves the self tier once infra is ready + on every users/subscription
  // sync and writes it back to the device account.
  useDeviceAccountTierSync({ userId, ready: deviceServing });

  // And a local copy of the account's avatar for the same picker: it
  // renders with nobody signed in, so it can only show a file this device holds,
  // and this is where the file is made — while a session exists to open it.
  useDeviceAccountAvatarSync({ userId, ready: deviceServing });

  // Fill what the Wallet and the own Profile screens read first, so they open
  // ready: at start, and on a foreground past the stale window.
  useBackgroundWarm({ userId, ready: deviceServing });

  // Protocol device identity. Mounted here rather than at the
  // tail of network sync, which
  // bails whenever the active user changes mid-flight and silently skipped
  // provisioning for any device that joined by restoring a recovery phrase.
  useCryptoV2Bootstrap({ userId, ready: accountLive });

  // Enforce the user's storage retention + max-size limits on boot (auto-cleanup
  // of the on-device media cache). Local-only, runs once per session.
  useStorageAutoCleanup({ ready: deviceServing });

  // Self-heal accounts stuck at is_active=0 (e.g. imported accounts whose signup
  // skipped user.finalize). Without this they're invisible to user-search.
  useAccountActivation({ userId, ready: accountLive });

  // Cross-device vanish: no longer a local listener here. The
  // account topic's announcement and the router's ACCOUNT_NOT_FOUND are only
  // suspicions; CompositionRoot verifies the signed vanish statement, records
  // it, and the removed-device gate covers the app with "Your account was
  // deleted" and the erase action.

  // Realtime inbound is now driven by the infra SyncEngine + ChangeEmitter
  // (started by `useLocalFirstBootstrap`). No legacy handler needed.

  // Network-sync ownership. `syncEncryptionToNetwork` — the
  // profile snapshot, the chat backfill, the vanished-users reconcile — runs
  // ONCE per account per session, gated by `syncedUserIdsRef`, and starts when
  // BOTH hold:
  //   - local encryption init proved the seed loads (`seedProvenFor`), the
  //     ordering the earlier consolidated effect lacked;
  //   - this device SERVES the account (`deviceServing`): a verified roster
  //     lists it and its session is bound.
  // The second was once missing. Those three calls are HTTP-invoked, so the router's
  // pending gate never saw them, and a device still waiting for approval was
  // handed the account's conversations, members and ciphertext rows before
  // anyone approved it. With the namespace's device policy `function` the
  // gateway refuses them to a pending session (DEVICE_PENDING_APPROVAL); this
  // is the client's half — it does not ask until it may, and it asks once it
  // is admitted, which the old inline start (right after sign-in) could not.
  useEffect(() => {
    if (!userId || seedProvenFor !== userId || !deviceServing) return;
    if (syncedUserIdsRef.current.has(userId)) return;
    syncedUserIdsRef.current.add(userId);
    // Cancellation contract: sync bails the moment userId diverges from
    // currentUserIdRef. Closure-capture the userId we started for so the
    // comparator is bound at call time, not at execution time.
    const capturedUserId = userId;
    syncEncryptionToNetwork(
      capturedUserId,
      setFlag,
      () => currentUserIdRef.current === capturedUserId,
    ).catch(err => {
      console.warn("[AuthProvider] Background network sync failed:", err);
      syncedUserIdsRef.current.delete(capturedUserId);
    });
  }, [userId, seedProvenFor, deviceServing, setFlag]);

  // Initialize presence manager
  usePresenceManager({
    userId,
    isIncognito,
    enabled: deviceServing,
  });

  // Keep `isIncognito` reactive to Ghost Trail toggles. The toggle
  // (toggleIncognito → userRepo.updateLocal) writes ghost_trail_enabled and
  // emits `users_changed`; without re-deriving here, AuthProvider's
  // isIncognito stays stale (it's a separate state from useSettingsFlow's
  // optimistic copy), so usePresenceManager never learns the user came OUT of
  // Ghost Trail and keeps suppressing ONLINE pings. Re-derive the actual
  // value (both directions) for the self user on every users_changed.
  useEffect(() => {
    if (!userId) return;
    let infra;
    try {
      infra = tryGetLocalFirstInfra();
    } catch {
      return;
    }
    if (!infra) return;
    const rederive = async () => {
      try {
        const user = await infra.userRepo.findById(userId);
        setIsIncognito(Boolean(user?.ghost_trail_enabled));
      } catch {
        // Transient read failure — the next users_changed re-derives.
      }
    };
    // Derive once on registration, not only on later events. Nothing emits
    // `users_changed` for the self row just because the app started, so without
    // this the value would sit at its initial `false` until the user happened to
    // change their own profile.
    void rederive();
    const off = infra.emitter.on("users_changed", (p?: { userId?: string }) => {
      // Only the self row affects our own presence gating.
      if (!p?.userId || p.userId === userId) void rederive();
    });
    return () => off();
    // `infraTick` is load-bearing, not decoration. AuthProvider is one of the
    // FIRST things to mount — well before `useLocalFirstBootstrap` resolves — so
    // `tryGetLocalFirstInfra()` returning null here is the NORMAL path, not an
    // edge case. With `[userId]` alone the effect bailed at the guard above and
    // never re-ran, so the `users_changed` listener was never registered at all
    // and `isIncognito` stayed `false` for the entire session. Ghost Trail could
    // then be toggled on, written, synced and applied, and this provider would
    // never learn: the presence heartbeat kept firing ONLINE pings that only the
    // second, always-fresh DB guard in usePresenceManager caught (visible as
    // "ONLINE suppressed — Ghost Trail active" every 25s, forever). Privacy held,
    // but on one guard instead of two. `useInfraTick` re-runs this the moment
    // infra exists — the same idiom useConversation / useUsers / usePresence and
    // three other hooks already use for exactly this race.
  }, [userId, infraTick]);

  useEffect(() => {
    let mounted = true;

    const fetchUserIncognito = async (userId: string): Promise<void> => {
      // Wait for SDK client to be ready (non-blocking, just for incognito status)
      await waitForClientReady(3000, 100);

      // Infra may not be bootstrapped yet on first sign-in or may have been
      // torn down (logout/vanish). Silent skip in both cases — the next
      // sign-in re-fetches once bootstrap completes.
      const infra = tryGetLocalFirstInfra();
      if (!infra) return;

      try {
        const user = await infra.userRepo.findById(userId);
        // Symmetric: set the ACTUAL value, not only true. The old
        // `if (ghost) setIsIncognito(true)` never reset to false, so once a
        // session ever saw ghost on, isIncognito stuck true forever →
        // usePresenceManager suppressed every ONLINE ping → the user never
        // appeared online again even with Ghost Trail off (the live-presence
        // bug). The users_changed subscription below keeps it reactive to
        // toggles.
        if (mounted) {
          setIsIncognito(Boolean(user?.ghost_trail_enabled));
        }
      } catch (error) {
        console.error("[AuthProvider] Error fetching user incognito status:", error);
      }
    };

    const tryInitializeEncryption = async (userId: string): Promise<boolean> => {
      try {
        // PHASE 1: Fast local initialization (SecureStore only - no network wait!)
        const success = await initializeEncryptionLocal(userId);

        // PHASE 2 (the network sync) starts when this device SERVES the account,
        // not here — see the effect that follows these two paths.
        if (success && mounted) setSeedProvenFor(userId);
        return success;
      } catch (error) {
        // LOCKED ≠ ABSENT: a cold-boot-before-first-unlock / VoIP wake
        // makes the keychain read throw. That is NOT a missing seed — do NOT
        // send the user to re-enter their recovery phrase. Defer: the
        // SessionRecoveryController shows the unlock banner and unlocks the
        // wallet on the next device-unlock, and the controller-"live" effect
        // below re-runs this init. NEVER needsRecovery on a transient lock.
        if (isKeychainLockError(error)) {
          console.warn(
            "[AuthProvider] ⏳ Encryption deferred — keychain locked; retry on device unlock",
          );
          return false;
        }
        console.warn("[AuthProvider] ⚠️ Encryption failed - setting recovery flag:", error);
        // Seed is missing - set flag for useAuthFlow to handle
        // useAuthFlow will redirect to verify-recovery step
        if (mounted) {
          setRecoveryUserId(userId);
          setNeedsRecovery(true);
        }
        return false;
      }
    };

    const restore = async () => {
      try {
        await authStore.restoreSession();

        const authState = authStore.getState();
        if (authState.status === "authenticated" && authState.userId) {
          setUserId(authState.userId);

          // Fetch incognito status (non-blocking)
          fetchUserIncognito(authState.userId);

          // Initialize encryption - BLOCKING: UI should not be accessible until ready
          // This prevents users from accessing chats before encryption is initialized
          console.log("[AuthProvider] 🔒 Waiting for encryption initialization...");
          const encryptionSuccess = await tryInitializeEncryption(authState.userId);

          if (mounted) {
            // Mark encryption as ready (either success or recovery mode)
            // If recovery is needed, needsRecovery flag is already set
            setIsEncryptionReady(true);
            console.log(`[AuthProvider] 🔓 Encryption ready (success: ${encryptionSuccess})`);
          }
        } else {
          // Not authenticated - no encryption needed
          if (mounted) {
            setIsEncryptionReady(true);
          }
        }

        if (mounted) {
          setIsRestoring(false);
        }
      } catch (error) {
        console.error("[AuthProvider] Error during session restore:", error);
        await authStore.clearSession();
        if (mounted) {
          setIsEncryptionReady(true); // Allow UI to show login
          setIsRestoring(false);
        }
      }
    };

    restore();

    return () => {
      mounted = false;
    };
  }, []);

  // Listen for auth state changes
  useEffect(() => {
    let previousUserId: string | undefined;

    const fetchUserIncognitoForSubscription = async (userId: string): Promise<void> => {
      // Wait for SDK client to be ready (non-blocking, just for incognito status)
      await waitForClientReady(3000, 100);

      // Same race guard as the mount path: infra may not be ready yet.
      const infra = tryGetLocalFirstInfra();
      if (!infra) {
        setIsIncognito(false);
        return;
      }

      try {
        const user = await infra.userRepo.findById(userId);
        setIsIncognito(Boolean(user?.ghost_trail_enabled));
      } catch (error) {
        console.error("[AuthProvider] Error fetching user incognito status:", error);
      }
    };

    const tryInitializeEncryptionForSubscription = async (userId: string): Promise<void> => {
      try {
        // PHASE 1: Fast local initialization (SecureStore only)
        await initializeEncryptionLocal(userId);

        // Mark encryption as ready immediately after local init
        setIsEncryptionReady(true);

        // PHASE 2 (the network sync) starts when this device SERVES the account,
        // not here — see the effect after the restore path.
        setSeedProvenFor(userId);
      } catch (error) {
        console.warn("[AuthProvider] ⚠️ Encryption failed - setting recovery flag:", error);
        // Seed is missing - set flag for useAuthFlow to handle
        setRecoveryUserId(userId);
        setNeedsRecovery(true);
        // Still mark as ready so UI can show recovery flow
        setIsEncryptionReady(true);
      }
    };

    const unsubscribe = authStore.subscribe(async state => {
      // Bootstrap infra as soon as we have a userId, even during pending_encryption
      // (onboarding steps after user.create but before mnemonic confirm). Without
      // this, handleNameSubmit / handleBioSubmit / Avatar all timeout waiting for
      // infra and fall back to phone-store queueing — works but is racey UX.
      if (
        (state.status === "authenticated" || state.status === "pending_encryption") &&
        state.userId &&
        state.userId !== previousUserId
      ) {
        console.log(
          `[AuthProvider] userId set in store (status=${state.status}) — propagating to bootstrap`,
        );
        setUserId(state.userId);
      }

      if (state.status === "authenticated" && state.userId) {
        // Handle user switch: reset encryption and reinitialize.
        if (previousUserId && previousUserId !== state.userId) {
          console.log(`[AuthProvider] User changed, resetting encryption`);
          // Block UI while re-initializing encryption for new user
          setIsEncryptionReady(false);
          // Reinitialize encryption for the new user (sets isEncryptionReady
          // when done + fires syncEncryptionToNetwork inline, deduped via
          // syncedUserIdsRef).
          tryInitializeEncryptionForSubscription(state.userId);
        } else if (!previousUserId) {
          // FRESH SIGNUP path: restore() saw no session, so its
          // tryInitializeEncryption was skipped. handleMnemonicConfirmed
          // has already done initializeEncryption + saveSeed, but nothing
          // has fired syncEncryptionToNetwork yet (which runs the snapshot
          // backfill). Run it here.
          // Idempotent: if restore() already handled this for an existing
          // session, syncedUserIdsRef squashes the duplicate.
          console.log(
            `[AuthProvider] New user authenticated, running encryption init for ${state.userId}`,
          );
          tryInitializeEncryptionForSubscription(state.userId);
        }

        setUserId(state.userId);
        previousUserId = state.userId;

        fetchUserIncognitoForSubscription(state.userId);
        // NOTE: Do NOT call tryInitializeEncryptionForSubscription on first restore
        // The first useEffect's restore() function already handles initial encryption setup
        // This prevents the race condition where both effects call upsert() concurrently
      } else if (state.status === "pending_encryption" && state.userId) {
        // Onboarding still in progress — userId is set in the store and we
        // already propagated it to bootstrap above; do not reset auth state.
      } else {
        if (previousUserId) {
          console.log("[AuthProvider] User logged out, resetting encryption");
          // Clear recovery flag to prevent stale state on next login
          setNeedsRecovery(false);
          setRecoveryUserId(null);
          // Reset sync state for next session. `syncInProgress` was removed in
          // the dual-bootstrap fix (per-userId cancellation supersedes it), and the
          // key-share sweep's once-per-session latch went with the sweep — only
          // the per-user dedup set is left to clear.
          syncedUserIdsRef.current.clear();
        }
        setSeedProvenFor(undefined);
        setUserId(undefined);
        setIsIncognito(false);
        setIsEncryptionReady(true); // No encryption needed when logged out
        previousUserId = undefined;
      }
    });

    return () => {
      unsubscribe();
    };
  }, []);

  // Show loading overlay while restoring session or initializing encryption.
  //
  // We DON'T gate on infraReady when the auth state is "pending_encryption"
  // (mid-signup): the onboarding screens (UsernameForm → NameForm → BioForm
  // → AvatarForm → MnemonicStep) don't read from local DB and can render
  // happily while the bootstrap finishes in the background. They call use
  // cases via `awaitInfraReady(...)` which polls until the infra singleton
  // is set, so the writes still land. Gating the render unmounts the
  // onboarding stack mid-flow and the router bounces the user back to
  // welcome — which has been the recurring "crash to welcome" symptom.
  //
  // For fully authenticated users (post mnemonic-confirm), keep the gate so
  // chat / settings / wallet screens that DO read from local DB don't render
  // before the DB is open.
  const gateOnInfra = userId && !infraReady && authStatus !== "pending_encryption";
  // `isLoggingOut` keeps the overlay up for the entire logout ceremony — from
  // the moment `performLogout` starts until navigation to /login settles and
  // the bootstrap chain's shutdown task has fully run. Without this gate,
  // `userId → undefined` flips `gateOnInfra` falsy and children render against
  // a half-torn-down infra (DB tables in flux from clearAllCaches, stale
  // singletons in GlobalCallOverlay's CallManager), causing the silent
  // crash-to-home-screen logout bug.
  //
  // A refused database open (`DbKeyError`) is its own surface, ahead of the
  // spinner: it never becomes ready, and the spinner was all it drew.
  //
  // While a device arrives in its account (a QR link, a typed phrase), the wait is
  // the arrival screen it was already on, not the spinner.
  const surface = authGateSurface({
    isLoggingOut,
    loggingOutSilent: authStore.getIsLoggingOutSilent(),
    userId,
    isRestoring,
    isEncryptionReady,
    gateOnInfra: !!gateOnInfra,
    infraError,
    arrival: linkArrival?.kind ?? null,
    online: net.isLoading || (net.isConnected && net.isInternetReachable),
  });
  // Said when it changes: which surface the gate drew, and on which mount (F2b).
  const surfaceKind = surface.kind;
  const arrivalKind = linkArrival?.kind ?? null;
  useEffect(() => {
    logger.info("authGate.surface", {
      kind: surfaceKind,
      isRestoring,
      isEncryptionReady,
      gateOnInfra: !!gateOnInfra,
      authStatus,
      link: arrivalKind,
      mount_id: mountId,
    });
  }, [surfaceKind, isRestoring, isEncryptionReady, gateOnInfra, authStatus, arrivalKind, mountId]);
  // A route a teardown asked for under its cover, other than the /login the fresh Stack lands
  // on by itself (the account picker): applied once the app is shown again (F2b).
  useEffect(() => {
    if (surfaceKind === "app") applyTeardownTarget();
  }, [surfaceKind]);
  // The tree under the gate stays mounted, frozen, under a wait's cover, and is unmounted
  // only by a teardown or an account switch (F2b, `AuthGateTree`, `gateTree`).
  let cover: ReactNode = null;
  switch (surface.kind) {
    case "silent_teardown":
      // App-Lock duress wipe: render a BLANK themed screen (no spinner, no text)
      // so the teardown reveals nothing — the screen just goes to the app
      // background and lands on /login.
      cover = <SilentTeardownScreen />;
      break;
    case "logging_out":
      // Vanish sets a custom "Deleting your account…" message; plain logout
      // leaves it null → LoadingOverlay's default "Signing you out…".
      cover = (
        <LoadingOverlay
          visible
          type="logging_out"
          message={authStore.getLoggingOutMessage() ?? undefined}
        />
      );
      break;
    case "database_refused":
      cover = <DatabaseRefusedScreen code={surface.code} />;
      break;
    case "infra_failed":
      // The build failed otherwise: said, never the spinner or "Adding this phone".
      cover = <InfraFailedScreen error={surface.error} />;
      break;
    case "arriving":
      // Covers as the spinner did; past SETTLE_SLOW_MS it offers the way off.
      cover = <GateArrivalScreen view={surface.view} />;
      break;
    case "loading":
      // The spinner; past SETTLE_SLOW_MS, said with the ways off.
      cover = <GateLoadingScreen signedIn={!!userId} />;
      break;
    case "app":
      break;
  }

  if (infraError) {
    // Surface bootstrap failure visibly rather than letting screens crash one
    // by one. User can pull-to-refresh / restart to retry.
    console.error("[AuthProvider] infra bootstrap error", infraError);
  }

  const { PaymentsHost } = paymentChannel;
  return (
    <AuthGateTree kind={surface.kind} userId={userId} cover={cover}>
      {/* The store's handed-back purchases are claimed once the account is
          served; the APK has nothing handed back. */}
      {PaymentsHost && userId && deviceServing && <PaymentsHost userId={userId} />}
      {children}
    </AuthGateTree>
  );
}
