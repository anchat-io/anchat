/**
 * useSettingsFlow Hook
 * Manages all settings screen logic
 * Adapted from anchat-ios home.tsx
 */

import { paymentChannel } from "@/channels/payments";
import { vanishConfirmMessage } from "../services/vanishMessage";
import { formatUserError } from "@/shared/errorMessages";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import type { User } from "@/domain/user";
import { useProfile } from "@/presentation/hooks";
import { useTheme } from "@/ui/theme";
import { useAuthUser } from "@/shared/hooks";
import { navigateAfterTeardown } from "@/providers/navigateAfterTeardown";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { showAlert } from "@/shared/alert";
import { tellIfProfileChangeHeld } from "@/features/settings/services/heldProfileNotice";
import { subscriptionService } from "@/features/subscription";
import { canEditUsername, canUseGhostTrail } from "@/features/subscription";
import { useWallet } from "@rootwallet-io/root/react";
import { logger } from "@/infrastructure/logger";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { parseRosterBlob } from "@/data/crypto/v2/rosterWire";
import { hasRecoveryKey } from "@/data/crypto/v2/rosterChain";
import { forgetConsequenceText } from "../services/forgetConsequence";
import {
  createLogoutSheet,
  FORGET_CONFIRM_TEXT,
  type ConsequenceRead,
  type LogoutSheet,
  type LogoutSheetDeps,
} from "../services/logoutSheet";
import { DomainError } from "@/core/use-cases/messages";
import { requireStepUp } from "@/features/auth/stepUp/requireStepUp";
import { presenceFor } from "@/shared/presenceSender";
import {
  openPermissionSettings,
  request as requestPermission,
  status as permissionStatus,
  usePermissionStatus,
} from "@/infrastructure/permissions";
import { notificationsSwitchShows, turnNotifications } from "../notificationsSwitch";
// Static: a logout or a vanish must not wait for the bundler to hand
// over the teardown.
import {
  logoutAndForget,
  takeBackUnconfirmedVanish,
  vanishAccountEverywhere,
} from "../services/accountTeardown";
import {
  vanishFailureOf,
  vanishTakeBackNotice,
  type VanishFailure,
  type VanishTakeBackOutcome,
} from "../services/vanishFailure";
import {
  clearUnconfirmedVanish,
  readUnconfirmedVanish,
} from "@/data/repositories/vanishUnconfirmed";

type ChainType = "ethereum" | "solana" | null;

interface UseSettingsFlowOptions {
  userId?: string;
}

interface UseSettingsFlowReturn {
  // User state
  user: User | null;
  userId: string | null;
  walletAddress: string | null;
  chainType: ChainType | null;
  isLoading: boolean;
  /** Live status text shown beneath the spinner during multi-step destructive
   *  actions (vanish account). null when no such action is in flight. */
  actionStatus: string | null;

  // Stats
  chatsCount: string;
  friendsCount: string;

  // Profile management
  handleUpdateUsername: (username: string) => Promise<boolean>;
  handleUpdateName: (name: string) => void;
  handleUpdateBio: (bio: string) => void;
  getStatusDisplay: (
    status: string | undefined,
    isIncognito?: boolean,
  ) => {
    label: string;
    color: string;
  };

  // Notification management
  notificationsEnabled: boolean;
  handleNotificationsToggle: (enabled: boolean) => Promise<void>;

  // Incognito management
  isIncognito: boolean;
  handleIncognitoToggle: (enabled: boolean) => Promise<void>;

  // Refresh
  refresh?: () => Promise<void>;
  silentRefresh?: () => Promise<void>;

  // Account actions
  /** Opens the Log out sheet. */
  handleLogout: () => void;
  /** The Log out sheet: whether it shows, and its flow (`services/logoutSheet.ts`). */
  logoutSheet: LogoutSheet & { visible: boolean };
  handleDeleteAccount: () => void;
  /** A vanish that did not finish, named; the overlay shows it with a retry. */
  vanishFailure: VanishFailure | null;
  retryVanish: () => Promise<void>;
  dismissVanishFailure: () => Promise<void>;
}

export function useSettingsFlow({
  userId: providedUserId,
}: UseSettingsFlowOptions = {}): UseSettingsFlowReturn {
  const { theme } = useTheme();
  const { userId: authUserId, walletAddress, chainType } = useAuthUser();
  const userId = providedUserId || authUserId;
  const { lock: lockWallet } = useWallet();

  const [isLoading, setIsLoading] = useState(false);
  const [actionStatus, setActionStatus] = useState<string | null>(null);
  const [chatsCount, setChatsCount] = useState("0");
  const [friendsCount, setFriendsCount] = useState("0");
  // The account's setting; the switch shows it AND this phone's permission (`notificationsSwitch.ts`).
  const [notificationsSetting, setNotificationsSetting] = useState(true);
  const notificationsPermission = usePermissionStatus("notifications");
  const notificationsEnabled = notificationsSwitchShows(
    notificationsSetting,
    notificationsPermission,
  );
  const [isIncognito, setIsIncognito] = useState(false);

  // Profile hook
  const {
    profile: user,
    updateProfile,
    refresh,
    silentRefresh,
  } = useProfile({
    userId: userId || "",
    enableRealtime: false,
  });

  // The device-account registry (the Account Picker's name and avatar) is written from the
  // account's own profile wherever it changes, by useDeviceAccountAvatarSync.

  // Load conversation and friends counts (extracted as callback for reuse)
  const loadCounts = useCallback(async () => {
    if (!userId) {
      setChatsCount("0");
      setFriendsCount("0");
      return;
    }

    try {
      const { getLocalFirstInfra } = await import("@/infrastructure/CompositionRoot");
      const infra = getLocalFirstInfra();

      // OPTIMIZATION: Single query instead of 2 separate queries
      // Filter out DIRECT conversations with blocked users (bidirectionally)
      // Also filter out PENDING_ACCEPTANCE conversations (message requests not yet accepted)
      const countsResult = await infra.db.getAll<{
        conversation_type: string;
        count: number;
      }>(
        `SELECT
          c.conversation_type,
          COUNT(DISTINCT c.conversation_id) as count
         FROM conversations c
         INNER JOIN conversation_participants cp ON cp.conversation_id = c.conversation_id
         WHERE cp.user_id = ? AND cp.left_at IS NULL
           AND c.status = 'ACTIVE'
           AND NOT EXISTS (
             SELECT 1 FROM user_blocks bu
             WHERE c.conversation_type = 'DIRECT'
               AND (
                 (bu.blocker_user_id = ? AND bu.blocked_user_id IN (
                   SELECT cp2.user_id FROM conversation_participants cp2
                   WHERE cp2.conversation_id = c.conversation_id AND cp2.user_id != ?
                 ))
                 OR
                 (bu.blocked_user_id = ? AND bu.blocker_user_id IN (
                   SELECT cp3.user_id FROM conversation_participants cp3
                   WHERE cp3.conversation_id = c.conversation_id AND cp3.user_id != ?
                 ))
               )
           )
         GROUP BY c.conversation_type`,
        [userId, userId, userId, userId, userId],
      );

      // Extract counts by type
      const counts: Record<string, number> = {};
      for (const row of countsResult) {
        counts[row.conversation_type] = row.count;
      }

      setChatsCount(String(counts.GROUP || 0));
      setFriendsCount(String(counts.DIRECT || 0));
    } catch (error) {
      console.error("[Settings] Error loading counts:", error);
      setChatsCount("0");
      setFriendsCount("0");
    }
  }, [userId]);

  // Initial load of counts
  useEffect(() => {
    loadCounts();
  }, [userId, loadCounts]);

  // The notifications switch follows the local settings row: a
  // change made on another device is synced into user_settings and announced as
  // `user_settings_changed`, so the switch re-reads then instead of only on
  // mount. The re-read goes through the write connection: the event
  // fires for the row that was just committed.
  const liveInfra = useInfra();
  useEffect(() => {
    if (!userId || !liveInfra) return;
    let cancelled = false;
    const read = async () => {
      try {
        const settings = await liveInfra.userSettingsRepo.findByUserIdFresh(userId);
        if (!cancelled && settings) {
          setNotificationsSetting(Boolean(settings.notifications_enabled));
        }
      } catch (error) {
        logger.error("settings.notifications_read_failed", error);
      }
    };
    void read();
    const off = liveInfra.emitter.on(`user_settings_changed:${userId}`, () => void read());
    return () => {
      cancelled = true;
      off();
    };
  }, [userId, liveInfra]);

  // OPTIMIZATION: Combined subscriptions in single useEffect with InteractionManager
  // This delays subscription setup until after tab switch animations complete
  const countsDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!userId) return;

    const unsubscribes: Array<() => void> = [];
    let isCancelled = false;

    // Delay subscriptions until after animations complete to avoid jank during tab switch
    const { InteractionManager } = require("react-native");
    const interactionHandle = InteractionManager.runAfterInteractions(async () => {
      if (isCancelled) return;

      try {
        const { getLocalFirstInfra } = await import("@/infrastructure/CompositionRoot");
        const infra = getLocalFirstInfra();

        const debouncedRefresh = () => {
          if (countsDebounceRef.current) clearTimeout(countsDebounceRef.current);
          countsDebounceRef.current = setTimeout(async () => {
            await loadCounts();
          }, 500);
        };

        // Local-first: re-count whenever the local DB sees blocks,
        // requests, or conversations change. Apply handlers fire these
        // events on every device once the matching apply runs.
        unsubscribes.push(infra.emitter.on(`blocked_changed:${userId}`, debouncedRefresh));
        // Message requests are conversation and participant rows: they reach
        // this count through `conversations_changed` (useMessageRequests.refresh
        // emits it too), with no event of their own.
        unsubscribes.push(infra.emitter.on(`conversations_changed`, debouncedRefresh));
      } catch (error) {
        console.error("[Settings] Error setting up subscriptions:", error);
      }
    });

    return () => {
      isCancelled = true;
      interactionHandle.cancel();
      if (countsDebounceRef.current) {
        clearTimeout(countsDebounceRef.current);
        countsDebounceRef.current = null;
      }
      unsubscribes.forEach(unsub => unsub());
    };
  }, [userId, loadCounts]);

  // Load incognito state from user profile
  useEffect(() => {
    if (user && user.ghost_trail_enabled !== undefined && user.ghost_trail_enabled !== null) {
      // Convert to boolean (database stores as 1/0)
      setIsIncognito(Boolean(user.ghost_trail_enabled));
    }
  }, [user]);

  // Helper to get status display
  const getStatusDisplay = useCallback(
    (status: string | undefined, isIncognito?: boolean) => {
      if (isIncognito) {
        return { label: "Incognito", color: "#667676" };
      }

      switch (status) {
        case "ONLINE":
          return { label: "Online", color: theme.colors.success };
        case "OFFLINE":
          return { label: "Offline", color: theme.colors.textSecondary };
        default:
          return { label: "Offline", color: theme.colors.textSecondary };
      }
    },
    [theme.colors.success, theme.colors.textSecondary],
  );

  // Update bio
  const handleUpdateBio = useCallback(
    async (bio: string) => {
      if (!userId) return;
      try {
        await updateProfile({ bio });
        await refresh();
      } catch (error) {
        console.error("[Settings] Error updating bio:", error);
        showAlert("Error", "Failed to update bio");
        return;
      }
      await tellIfProfileChangeHeld(userId);
    },
    [userId, updateProfile, refresh],
  );

  // Update username (with availability check)
  const handleUpdateUsername = useCallback(
    async (newUsername: string): Promise<boolean> => {
      if (!userId) return false;
      try {
        // Tier gate — Free users cannot change username
        const { tier } = await subscriptionService.resolveTier(userId);
        if (!canEditUsername(tier)) {
          showAlert(
            "Premium feature",
            "Editing your username requires a Premium or VIP subscription.",
          );
          return false;
        }

        // Asked of the SERVER before the optimistic write, reserved names
        // included: a name taken by an account this device never met
        // passed a check of the local `users` rows, and the refusal came later
        // through the outbox. The editor asks the same
        // question while the person types (`useUsernameAvailability`).
        const { isUsernameAvailableOnServer } =
          await import("@/presentation/hooks/useUsernameAvailability");
        if (!(await isUsernameAvailableOnServer(newUsername))) {
          showAlert("Username taken", "That username is already in use — please choose another.");
          return false;
        }

        await updateProfile({ username: newUsername });
        await tellIfProfileChangeHeld(userId);
        return true;
      } catch (error) {
        const code = error instanceof DomainError ? error.code : undefined;
        if (code === "USERNAME_INVALID") {
          showAlert(
            "Invalid username",
            "Usernames must start with a letter and can only contain letters, numbers and underscores (up to 32 characters).",
          );
        } else if (code === "USERNAME_TAKEN") {
          showAlert("Username taken", "That username is already in use — please choose another.");
        } else {
          logger.error("username update failed", { error });
          showAlert("Couldn't update username", "Something went wrong. Please try again.");
        }
        return false;
      }
    },
    [userId, updateProfile],
  );

  // Update display name (no uniqueness check)
  const handleUpdateName = useCallback(
    async (name: string) => {
      if (!userId) return;
      try {
        await updateProfile({ display_name: name });
      } catch (error) {
        console.error("[Settings] Error updating name:", error);
        showAlert("Error", "Failed to update name");
        return;
      }
      await tellIfProfileChangeHeld(userId);
    },
    [userId, updateProfile],
  );

  // Incognito mode handlers
  const handleIncognitoToggle = useCallback(
    async (enabled: boolean) => {
      if (!userId) return;

      // Tier gate on turning it ON only.
      //
      // The guard used to return for BOTH directions, so a user whose
      // subscription lapsed while Ghost Trail was on could not turn it off —
      // the switch answered "Premium feature" to someone trying to STOP using
      // the feature, and left them hidden from presence, receipts, mentions and
      // member lists with no way out.
      //
      // A gate must never be able to strand someone in the protected state.
      // Same rule as the privacy exceptions, which always allow revoking, and
      // the same `next && isTierAllowed` shape voice mask, screenshot block and
      // touch reveal already use.
      if (enabled) {
        const { tier } = await subscriptionService.resolveTier(userId);
        if (!canUseGhostTrail(tier)) {
          showAlert("Premium feature", "Incognito mode requires a Premium or VIP subscription.");
          return;
        }
      }

      setIsIncognito(enabled); // Optimistic update
      try {
        const infra = getLocalFirstInfra();
        const { toggleIncognito } = await import("@/core/use-cases/settings");
        // One flag, one transaction: read receipts, presence, mentions and the
        // member list all follow ghost_trail_enabled, so there is no second
        // write a kill could leave undone.
        await toggleIncognito(
          { userId, enabled },
          { db: infra.db, userRepo: infra.userRepo, outbox: infra.outboxRepo },
        );

        // DRIVE PRESENCE EXPLICITLY off the toggle.
        // toggleIncognito only writes ghost_trail_enabled, so presence is
        // requested here: ON → OFFLINE (clears the ephemeral key → peers'
        // chat-list dot greys in ~1.5s, the privacy guarantee), OFF → ONLINE.
        // Routing this through usePresenceManager's isIncognito-prop reaction
        // (users_changed → AuthProvider re-derive → prop flip → effect re-run)
        // did NOT reliably fire the clear on device, so the request is made
        // directly. It goes to the device's one presence coalescer, like every
        // other sender: a second sender would leave the coalescer believing
        // something peers do not hold. Urgent: the privacy clear must not wait
        // out a settle window. The ONLINE reasserts, because Ghost OFF must say
        // it whatever was said last. The deliverer refuses ONLINE while the
        // fresh ghost flag is set, which is what stops the 25s heartbeat from
        // re-onlining a ghost user.
        presenceFor(userId).request(enabled ? "OFFLINE" : "ONLINE", {
          urgent: true,
          reassert: true,
        });

        // Refresh profile to sync with latest local state.
        await refresh();
        console.log(
          `[Settings] Incognito mode updated: ${enabled}, status set to ${
            enabled ? "OFFLINE" : "ONLINE"
          }`,
        );
      } catch (error) {
        console.error("[Settings] Error updating incognito mode:", error);
        setIsIncognito(!enabled); // Revert on error
        showAlert("Error", "Failed to update incognito mode. Please try again.");
      }
    },
    [userId, refresh],
  );

  // Helper to clear all caches and storage

  // Notification management. The switch holds the account's setting and this phone's permission:
  // on writes the setting (if it was off) and then asks the OS, or opens its settings page when it
  // will never ask again; the grant reaches the push registration through the permission listener.
  const handleNotificationsToggle = useCallback(
    async (enabled: boolean) => {
      if (!userId) return;
      try {
        const { toggleUserSetting } = await import("@/core/use-cases/settings");
        const { getLocalFirstInfra } = await import("@/infrastructure/CompositionRoot");
        const infra = getLocalFirstInfra();
        const step = await turnNotifications(enabled, {
          settingOn: async () => {
            const settings = await infra.userSettingsRepo.findByUserIdFresh(userId);
            return settings ? Boolean(settings.notifications_enabled) : true;
          },
          writeSetting: async on => {
            await toggleUserSetting(
              { userId, field: "notifications_enabled", value: on },
              {
                db: infra.db,
                userSettingsRepo: infra.userSettingsRepo,
                outbox: infra.outboxRepo,
              },
            );
            setNotificationsSetting(on);
            // The setting above is what the SERVER reads (message-push-handler
            // skips a recipient whose notifications_enabled is 0). On Android that
            // is only half the story: the ntfy subscriber is a foreground service
            // holding a socket and a wake lock, and it used to keep running after
            // the toggle went off — the device paid the whole battery cost to
            // listen for pushes the server had already decided not to send. Bringing it in line is delegated rather than decided here,
            // so this screen and the registration path cannot disagree about when
            // the service should run.
            const { syncNtfySubscriptionToSettings } =
              await import("@/shared/hooks/useOramaPushRegistration");
            await syncNtfySubscriptionToSettings(userId);
          },
          readPermission: () => permissionStatus("notifications"),
          promptPermission: () => requestPermission("notifications"),
          openPermissionSettings: () => openPermissionSettings("notifications"),
        });
        logger.info("settings.notifications_switched", { on: enabled, permission_step: step });
      } catch (error) {
        // The switch shows what stands (the setting as written, the permission as the OS says),
        // so a failure leaves nothing drawn that is not true; it is said here.
        logger.error("settings.notifications_switch_failed", error);
      }
    },
    [userId],
  );

  // Logout / Logout & Forget — thin wrapper over the shared teardown.
  const performLogout = useCallback(
    async (forgetSeed: boolean) => {
      try {
        setIsLoading(true);
        // THE single teardown lives in accountTeardown.logoutAndForget — the
        // SAME function the App-Lock destruct (duress / N-fails
        // wipe) calls, so there is exactly ONE quiesce-then-wipe ordering, not
        // two. A hand-rolled second copy that skipped rpc.stop()/syncEngine.stop()
        // was the destruct crash; consolidating here kills that whole bug class.
        await logoutAndForget({
          forgetSeed,
          userId: userId ?? null,
          lockWallet,
          navigate: () => navigateAfterTeardown("/login"),
          onStatus: setActionStatus,
        });
      } catch (error) {
        console.error("[Settings] Logout error:", error);
        setActionStatus(null);
        showAlert("Error", "Failed to logout. Please try again.");
        setIsLoading(false);
      }
    },
    [userId, lockWallet],
  );

  // Logout: a sheet with today's words. It reads what forgetting costs when
  // it opens, and acts on a choice only once it is fully closed, so the logout's
  // overlay or the second question never opens over it (`services/logoutSheet.ts`).
  const [logoutSheetVisible, setLogoutSheetVisible] = useState(false);
  // The sheet's flow lives as long as the screen and reads the newest handlers.
  const currentLogoutDeps: LogoutSheetDeps = {
    setVisible: setLogoutSheetVisible,
    readConsequence: () => forgetConsequence(userId),
    performLogout,
    confirmForget: consequence => void confirmForget(consequence),
  };
  const logoutDeps = useRef(currentLogoutDeps);
  logoutDeps.current = currentLogoutDeps;
  const logoutFlow = useMemo(() => createLogoutSheet(() => logoutDeps.current), []);
  const handleLogout = logoutFlow.open;

  // "Forget this account?" a second time, as before, with what the sheet's read found.
  // A failed read is logged by name and never shown: the cost is then unknown, the
  // same fact as no recorded roster, so the question says it conditionally.
  async function confirmForget(consequence: Promise<ConsequenceRead>): Promise<void> {
    const read = await consequence;
    if (!read.ok) {
      logger.error("settings.forget_consequence_read_failed", {
        message: read.error instanceof Error ? read.error.message : String(read.error),
      });
    }
    const cost = read.ok ? read.text : forgetConsequenceText(null);
    showAlert(FORGET_CONFIRM_TEXT.title, FORGET_CONFIRM_TEXT.lead + cost, [
      { text: FORGET_CONFIRM_TEXT.cancel, style: "cancel" },
      {
        text: FORGET_CONFIRM_TEXT.confirm,
        style: "destructive",
        onPress: async () => {
          await performLogout(true);
        },
      },
    ]);
  }

  // Delete account (Vanish).
  //
  // A failure is shown INSIDE the overlay that showed "Vanishing your account…"
  // (`vanishFailure`), never as an alert opened as that overlay closes: on
  // Android two native modals swapped in one commit (the overlay hiding, the
  // themed alert showing) left the closing one painted on screen with its last
  // text, and the alert never appeared. The overlay stays
  // up and turns into the named failure with "Try again" and "Close".
  const [vanishFailure, setVanishFailure] = useState<VanishFailure | null>(null);
  // One vanish at a time from this screen: a second tap, or "Try
  // again" while one runs, queues no second request and second set of notices.
  const vanishRunning = useRef(false);

  const runVanishOnce = useCallback(async () => {
    if (!userId) {
      showAlert(
        "Error",
        formatUserError({
          message: "Something went wrong with your account. Log out and back in.",
          code: "AUTH-030",
        }),
      );
      return;
    }
    // Step-up authentication, after the user has said
    // yes and before anything is sent — again on a retry, which signs a new
    // request. Only this user-initiated vanish: the App Lock duress vanish must
    // never ask or warn, since that would give it away.
    const allowed = await requireStepUp({ reason: "Vanish your account" });
    if (!allowed) return;
    // One commit: the failure (if any) gives way to the progress, so the
    // overlay never closes between them.
    setVanishFailure(null);
    setIsLoading(true);
    try {
      // THE single vanish teardown — the SAME function the App-Lock destruct
      // calls (accountTeardown.vanishAccountEverywhere). It waits for the
      // server-side account.vanish to confirm before wiping (peers get purged);
      // when it cannot, it throws its named error and nothing is erased.
      await vanishAccountEverywhere({
        userId,
        lockWallet,
        navigate: () => navigateAfterTeardown("/login"),
        onStatus: setActionStatus,
      });
    } catch (error) {
      const failure = vanishFailureOf(error);
      logger.error("settings.vanish_failed", { kind: failure.kind, message: failure.message });
      setActionStatus(null);
      setVanishFailure(failure);
      setIsLoading(false);
    }
  }, [userId, lockWallet]);

  const runVanish = useCallback(async () => {
    if (vanishRunning.current) return;
    vanishRunning.current = true;
    try {
      await runVanishOnce();
    } finally {
      vanishRunning.current = false;
    }
  }, [runVanishOnce]);

  const handleDeleteAccount = useCallback(() => {
    showAlert("Vanish Account", vanishConfirmMessage(paymentChannel.vanishWarning), [
      { text: "Cancel", style: "cancel" },
      { text: "Vanish", style: "destructive", onPress: () => void runVanish() },
    ]);
  }, [runVanish]);

  /**
   * An unconfirmed vanish left its request and its notices queued: they would
   * land later and erase the account with nobody asking. Taken
   * back, and what could not be is said in the overlay; null: nothing is left.
   */
  const takeBackFailed = useCallback(
    async (failure: VanishFailure): Promise<VanishFailure | null> => {
      if (!failure.vanishKey) {
        // Shown again from the start's settle (nothing left to take back): closing it ends it.
        if (userId) await clearUnconfirmedVanish(getLocalFirstInfra().db, userId);
        return null;
      }
      try {
        return vanishTakeBackNotice(await takeBackUnconfirmedVanish(failure.vanishKey, userId));
      } catch (error) {
        logger.error("settings.vanish_take_back_failed", {
          message: error instanceof Error ? error.message : String(error),
        });
        return {
          kind: "taken-back",
          title: "Vanish still queued",
          message:
            "This phone could not take the vanish back. It may still be sent and erase your account.",
          retryable: false,
        };
      }
    },
    [userId],
  );

  // One settle of the panel at a time: two taps took the vanish back twice, or
  // took it back while a new try was being signed.
  const vanishSettling = useRef(false);
  const retryVanish = useCallback(async () => {
    if (vanishRunning.current || vanishSettling.current) return;
    vanishSettling.current = true;
    try {
      const failure = vanishFailure;
      if (failure) {
        // The earlier request first: a new try is a new, freshly signed request,
        // and two would tell every contact twice.
        const left = await takeBackFailed(failure);
        if (left) {
          setVanishFailure(left);
          return;
        }
      }
      await runVanish();
    } finally {
      vanishSettling.current = false;
    }
  }, [vanishFailure, takeBackFailed, runVanish]);

  const dismissVanishFailure = useCallback(async () => {
    const failure = vanishFailure;
    if (!failure || vanishSettling.current) return;
    vanishSettling.current = true;
    try {
      setVanishFailure(await takeBackFailed(failure));
    } finally {
      vanishSettling.current = false;
    }
  }, [vanishFailure, takeBackFailed]);

  // What the start's settle kept to show (an app killed with the panel up, and something had
  // already left): shown again here until the person closes it.
  useEffect(() => {
    if (!userId || !liveInfra) return;
    let alive = true;
    void readUnconfirmedVanish(liveInfra.db, userId)
      .then(rec => {
        if (!alive || !rec?.outcome) return;
        const notice = vanishTakeBackNotice(JSON.parse(rec.outcome) as VanishTakeBackOutcome);
        if (notice) setVanishFailure(current => current ?? { ...notice, vanishKey: undefined });
      })
      .catch(err =>
        logger.error("settings.vanish_unconfirmed_read_failed", {
          message: err instanceof Error ? err.message : String(err),
        }),
      );
    return () => {
      alive = false;
    };
  }, [userId, liveInfra]);

  return {
    // User state
    user,
    userId,
    walletAddress,
    chainType,
    isLoading,
    actionStatus,

    // Stats
    chatsCount,
    friendsCount,

    // Profile management
    handleUpdateUsername,
    handleUpdateName,
    handleUpdateBio,
    getStatusDisplay,

    // Notification management
    notificationsEnabled,
    handleNotificationsToggle,

    // Incognito management
    isIncognito,
    handleIncognitoToggle,

    // Refresh
    refresh,
    silentRefresh,

    // Account actions
    handleLogout,
    logoutSheet: { ...logoutFlow, visible: logoutSheetVisible },
    handleDeleteAccount,
    vanishFailure,
    retryVanish,
    dismissVanishFailure,
  };
}

/** What forgetting this device costs, from the head this device recorded. */
async function forgetConsequence(userId: string | null | undefined): Promise<string> {
  if (!userId) return forgetConsequenceText(null);
  const seen = await getLocalFirstInfra().ownRosterRepo.find(userId);
  if (!seen?.roster_blob || !seen.account_sig) return forgetConsequenceText(null);
  const roster = parseRosterBlob(seen.roster_blob, seen.account_sig, seen.cosig);
  return forgetConsequenceText({
    hasRecoveryWords: hasRecoveryKey(roster.recoveryPub),
    deviceCount: roster.devices.length,
  });
}
