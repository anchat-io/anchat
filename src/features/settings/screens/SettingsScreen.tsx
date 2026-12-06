/**
 * Settings Screen
 * User profile, app settings, and account management
 */

import { useLocationContext } from "@/contexts/LocationContext";
import { NetworkStatusDrawer } from "@/features/chats/components/NetworkStatusDrawer";
import { useNetworkDrawer } from "@/features/chats/hooks/useNetworkDrawer";
import { useTheme } from "@/ui/theme";
import { usePendingDeviceAlert } from "@/presentation/hooks/usePendingDeviceAlert";
import { GlassHeader, LoadingSpinner, SettingsCard } from "@/ui";
import * as Application from "expo-application";
import { appVersionText, gatewayVersionText } from "@/shared/aboutVersions";
import { useGatewayVersion } from "@/presentation/hooks/useGatewayVersion";
import { BIO_MAX_LENGTH } from "@/shared/constants/profileLimits";
import { useRefreshOnFocus } from "@/shared/hooks/useRefreshOnFocus";
import { useLiquidGlass } from "@/shared/hooks";
import { getConnectionLayer } from "@/infrastructure/sync/connection";
import { useConversationsContext } from "@/contexts/ConversationsContext";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { useLinkHandler } from "@/features/browser/hooks/useLinkHandler";
import React, { useMemo, useRef, useState, useCallback, useEffect } from "react";
import {
  DeviceEventEmitter,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import Animated from "react-native-reanimated";
import { Pressable as MotionPressable } from "@/ui/motion";
import { useProfileScroll } from "@/ui/ProfileIdentityCard";
import { HERO_AVATAR_OVERLAP, OWN_HERO_AVATAR_EXTENT } from "@/ui/ProfileCover";
import { OwnTitleAvatar } from "../components/ProfileHero/OwnTitleAvatar";
import { TITLE_AVATAR_SIZE, titleAvatarRange } from "@/ui/ProfileIdentityCard/titleAvatarScroll";
import { PrivateTextInput, type PrivateTextInputRef } from "@/ui/PrivateTextInput";
import { LockAwareModal } from "@/ui/LockAwareModal";
import { IconSymbol } from "@/ui/IconSymbol";
import { LinearGradient } from "expo-linear-gradient";
import { useAlert } from "@/contexts/AlertContext";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { PremiumSection } from "../components/PremiumSection";
import { giftCodeEntryAllowed } from "@/features/subscription/giftEntry";
import { ProfileHero } from "../components/ProfileHero/ProfileHero";
import { useSettingsFlow } from "../hooks/useSettingsFlow";
import {
  USERNAME_AVAILABILITY_TEXT,
  useUsernameAvailability,
} from "@/presentation/hooks/useUsernameAvailability";
import { DefaultDmBackgroundCard } from "@/features/chats/backgrounds/DefaultDmBackgroundCard";
import { useSubscription, getTierColor } from "@/features/subscription";
import { useCallsDisabledGlobal } from "../hooks/useCallsDisabledGlobal";
import { KeyboardDictationCard } from "../components/KeyboardDictationCard";
import { KeyboardSuggestionsCard } from "../components/KeyboardSuggestionsCard";
import { NotificationShownCard } from "../components/NotificationShownCard";
import { LinkPreviewsCard } from "../components/LinkPreviewsCard";
import { VanishFailurePanel } from "../components/VanishFailurePanel";
import { LogoutSheet } from "../components/LogoutSheet";
import { createStyles } from "./SettingsScreen.styles";
import { ownProfileWarmGate, profileWarmKey } from "../warm/ownProfileWarm";
import { avatarStateOf } from "../warm/avatarState";
import { useFirstPaintLog } from "@/shared/hooks/useFirstPaintLog";
import { ownAvatarOf } from "@/shared/ownAvatar";
import { sessionAvatarUri, userAvatarCacheKey } from "@/ui/UserAvatar/avatarFetch";
import { authStore } from "@/state/stores/authStore";
import { SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";
import { ENV } from "@/config/env";
import { isDeletedByDeleteConversation } from "@/core/use-cases/conversations";

export default function SettingsScreen() {
  const router = useGuardedRouter();
  // The page's scroll, on the UI thread: the cover and the title's avatar read it.
  const scroll = useProfileScroll();
  const { locationText } = useLocationContext();
  const { theme } = useTheme();
  // The About row: the app's NATIVE version and build, and the gateway's version
  // as the connection-time reader holds it. Nothing is fetched here.
  const appText = appVersionText(
    Application.nativeApplicationVersion,
    Application.nativeBuildVersion,
  );
  const gatewayText = gatewayVersionText(useGatewayVersion());
  const pendingDeviceAlert = usePendingDeviceAlert();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const hasGlassSupport = useLiquidGlass();
  const { isNetworkDrawerVisible, openNetworkDrawer, closeNetworkDrawer } = useNetworkDrawer();
  const { showAlert } = useAlert();
  const insets = useSafeAreaInsets();
  // The own cover (a friend's is insets + 150): a little lower than at first.
  const coverHeight = insets.top + 170;
  // The bar's bottom (GlassHeader: the inset, a 44-point panel, 8 under it): the
  // title's avatar comes in while the hero's avatar passes under it.
  const titleAvatarScroll = titleAvatarRange(
    coverHeight - HERO_AVATAR_OVERLAP,
    OWN_HERO_AVATAR_EXTENT,
    insets.top + 52,
  );
  const { conversations, deleteConversation } = useConversationsContext();
  const { handleLinkPress } = useLinkHandler();

  const {
    user,
    isLoading: isActioning,
    actionStatus,
    handleUpdateUsername,
    handleUpdateName,
    handleUpdateBio,
    handleIncognitoToggle,
    handleLogout,
    logoutSheet,
    handleDeleteAccount,
    vanishFailure,
    retryVanish,
    dismissVanishFailure,
    notificationsEnabled,
    handleNotificationsToggle,
    isIncognito,
    silentRefresh,
  } = useSettingsFlow();

  // Tier accent for hero backdrop. Free → null (no top-of-screen glow).
  const { tier, tierKnown } = useSubscription(user?.user_id);
  // Mount -> the users row and the tier are there, and whether the
  // background warm had completed before this mount. `avatar` is a separate
  // fact, read at that moment: no avatar, the file in the session map, or still
  // to come (the avatar view is not awaited here).
  const profileAuthUserId = authStore.getState().userId;
  useFirstPaintLog(
    "profile.first_paint",
    !!user && tierKnown,
    () =>
      profileAuthUserId ? ownProfileWarmGate.isWarm(profileWarmKey(profileAuthUserId)) : false,
    user
      ? {
          avatar: avatarStateOf(
            ownAvatarOf(user),
            url => userAvatarCacheKey(user.user_id, url),
            key => sessionAvatarUri(key) !== null,
          ),
        }
      : undefined,
  );
  const callsDisabled = useCallsDisabledGlobal(user?.user_id);
  const heroAccent = getTierColor(tier);

  // Privacy actions live inline inside the Stealth Mode toggle in the
  // PremiumSection card (display + copy + rotate). No separate Privacy
  // section here.

  useRefreshOnFocus(silentRefresh || (() => {}), 7000);

  // Dev controls state
  const connectionLayer = getConnectionLayer();
  const [currentGateway] = useState<string | null>(
    connectionLayer.isInitialized() ? connectionLayer.getCurrentGateway() : null,
  );
  const [isDeletingAll, setIsDeletingAll] = useState(false);

  const handleDeleteAllData = useCallback(() => {
    showAlert(
      "Delete All Data",
      "This will PERMANENTLY DELETE all messages, conversations, groups, and friends. This cannot be undone!",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Delete Everything",
          style: "destructive",
          onPress: async () => {
            setIsDeletingAll(true);
            try {
              // Rooms go with their group (isDeletedByDeleteConversation).
              for (const conv of conversations) {
                if (conv.conversation_id && isDeletedByDeleteConversation(conv.conversation_type)) {
                  await deleteConversation(conv.conversation_id);
                }
              }
              showAlert("Done", "All data has been deleted.");
            } catch (error) {
              console.error("[SettingsScreen] Delete all error:", error);
              showAlert("Error", "Failed to delete some data.");
            } finally {
              setIsDeletingAll(false);
            }
          },
        },
      ],
    );
  }, [conversations, deleteConversation, showAlert]);

  // Account-type-aware export options. A seed-backed (root wallet) account shows
  // the recovery phrase + a private-key export per chain it holds; an imported
  // single-key account shows ONLY that one chain's private key and no recovery
  // phrase (it has no mnemonic). Driven off our own truth: the stored mnemonic
  // (seed vs imported) + the local `wallets` rows (which chains exist). A seed
  // account derives all three chains from the one mnemonic, so it always has a
  // BTC key (exported as compressed WIF by the Root Wallet SDK).
  // Default to the FULL root-account menu (seed phrase + all SDK-derived
  // chains). This is the common case AND the fail-open default: the recovery
  // phrase is a core backup feature that must NEVER vanish on a detection
  // glitch. We only RESTRICT to a single chain when we POSITIVELY detect an
  // imported-private-key account (no stored mnemonic).
  const handleShowGatewayStatus = useCallback(() => {
    const allGateways = connectionLayer.getAllGateways();
    const current = connectionLayer.getCurrentGateway();
    const state = connectionLayer.getState();
    const statusText = allGateways
      .map((url, i) => {
        const isCurrent = url === current ? " (current)" : "";
        return `${i + 1}. ${url}${isCurrent}`;
      })
      .join("\n\n");
    showAlert("Gateway Status", `Connection: ${state}\n\n${statusText}`, [{ text: "OK" }]);
  }, [connectionLayer]);

  const handleDebugDatabase = useCallback(async () => {
    try {
      const { getLocalFirstInfra } = await import("@/infrastructure/CompositionRoot");
      const infra = getLocalFirstInfra();
      const details: string[] = [];
      const currentUserId = user?.user_id;

      if (currentUserId) {
        const myGroups = await infra.db.getAll<{ conversation_id: string; name: string }>(
          `SELECT c.conversation_id, c.name FROM conversations c
           INNER JOIN conversation_participants cp ON cp.conversation_id = c.conversation_id
           WHERE cp.user_id = ? AND cp.left_at IS NULL AND c.conversation_type = 'GROUP'`,
          [currentUserId],
        );
        details.push(`MY GROUPS: ${myGroups.length}`);
        for (const g of myGroups.slice(0, 5)) {
          details.push(`  - ${g.name || g.conversation_id.substring(0, 8)}`);
        }
        details.push("");
      }

      const users = await infra.db.getAll<{ count: number }>(`SELECT COUNT(*) as count FROM users`);
      showAlert(
        "Database Status",
        `User: ${currentUserId?.substring(0, 8) || "?"}\nTotal Users: ${users[0]?.count || 0}\n\n${details.join("\n")}`,
        [{ text: "OK" }],
      );
    } catch (error) {
      console.error("[SettingsScreen] Debug error:", error);
      showAlert("Error", String(error));
    }
  }, [user?.user_id]);

  // Bio editor (inline overlay, no Modal - works on both platforms)
  const [bioEditorVisible, setBioEditorVisible] = useState(false);
  const [bioEditorText, setBioEditorText] = useState("");
  const bioInputRef = useRef<PrivateTextInputRef>(null);

  useEffect(() => {
    const sub = DeviceEventEmitter.addListener("settings:showBioEditor", () => {
      setBioEditorText(user?.bio || "");
      setBioEditorVisible(true);
      setTimeout(() => bioInputRef.current?.focus(), 100);
    });
    return () => sub.remove();
  }, [user?.bio]);

  const handleBioEditorSave = useCallback(() => {
    const trimmed = bioEditorText.trim();
    if (trimmed !== (user?.bio || "")) {
      handleUpdateBio(trimmed);
    }
    setBioEditorVisible(false);
  }, [bioEditorText, user?.bio, handleUpdateBio]);

  const hasBioChanges = bioEditorText.trim() !== (user?.bio || "");

  // Username editor
  const [usernameEditorVisible, setUsernameEditorVisible] = useState(false);
  const [usernameEditorText, setUsernameEditorText] = useState("");
  const [usernameSaving, setUsernameSaving] = useState(false);
  const usernameInputRef = useRef<PrivateTextInputRef>(null);

  useEffect(() => {
    const sub = DeviceEventEmitter.addListener("settings:showUsernameEditor", () => {
      setUsernameEditorText(user?.username || "");
      setUsernameEditorVisible(true);
      setTimeout(() => usernameInputRef.current?.focus(), 100);
    });
    return () => sub.remove();
  }, [user?.username]);

  const handleUsernameEditorSave = useCallback(async () => {
    const trimmed = usernameEditorText.trim();
    if (!trimmed || trimmed === (user?.username || "")) {
      setUsernameEditorVisible(false);
      return;
    }
    setUsernameSaving(true);
    const success = await handleUpdateUsername(trimmed);
    setUsernameSaving(false);
    if (success) {
      setUsernameEditorVisible(false);
    }
  }, [usernameEditorText, user?.username, handleUpdateUsername]);

  // Asked of the server while typing: Save only for a name that is free.
  const usernameAvailability = useUsernameAvailability(
    usernameEditorVisible ? usernameEditorText : "",
    user?.username ?? null,
  );
  // A name the operator granted this account is as good as a free one.
  const hasUsernameChanges =
    usernameAvailability.status === "available" || usernameAvailability.status === "granted";

  // Display name editor
  const [nameEditorVisible, setNameEditorVisible] = useState(false);
  const [nameEditorText, setNameEditorText] = useState("");
  const nameInputRef = useRef<PrivateTextInputRef>(null);

  useEffect(() => {
    const sub = DeviceEventEmitter.addListener("settings:showNameEditor", () => {
      setNameEditorText(user?.display_name || "");
      setNameEditorVisible(true);
      setTimeout(() => nameInputRef.current?.focus(), 100);
    });
    return () => sub.remove();
  }, [user?.display_name]);

  const handleNameEditorSave = useCallback(() => {
    const trimmed = nameEditorText.trim();
    if (trimmed && trimmed !== (user?.display_name || "")) {
      handleUpdateName(trimmed);
    }
    setNameEditorVisible(false);
  }, [nameEditorText, user?.display_name, handleUpdateName]);

  const hasNameChanges =
    nameEditorText.trim() !== (user?.display_name || "") && nameEditorText.trim().length >= 1;

  return (
    <View style={styles.container}>
      {/* Tier accent backdrop — only rendered for Premium/VIP. */}
      {heroAccent && (
        <LinearGradient
          colors={[`${heroAccent}40`, `${heroAccent}1A`, "transparent"]}
          locations={[0, 0.5, 1]}
          style={[styles.tierBackdrop, { height: insets.top + 320 }]}
          pointerEvents="none"
        />
      )}

      <Animated.ScrollView
        ref={scroll.scrollRef}
        onScroll={scroll.onScroll}
        scrollEventThrottle={16}
        style={styles.scrollView}
        contentContainerStyle={[styles.scrollContent, user && styles.scrollContentUnderCover]}
        showsVerticalScrollIndicator={false}
      >
        {/* The own profile on its cover, from the top of the screen. Edits stay
            on the + menu, whose items ProfileHero and the editors below listen to. */}
        <ProfileHero
          user={user}
          onAvatarUpdated={silentRefresh}
          scroll={scroll}
          coverHeight={coverHeight}
          titleCollapse={{ ...titleAvatarScroll, toSize: TITLE_AVATAR_SIZE }}
        />

        {/* The plan, then the Stealth Mode master and the six protections. No heading:
            "Premium" over a Free account's plan read as its tier. */}
        <View style={[styles.section, styles.sectionTightTop]}>
          <PremiumSection
            userId={user?.user_id}
            incognitoEnabled={isIncognito}
            onIncognitoToggle={handleIncognitoToggle}
            incognitoBusy={isActioning}
          />
        </View>

        {/* The settings, grouped: every row of before, in the same words. */}
        <View style={styles.section}>
          <GroupHeading label="Security" />
          <SettingsCard
            icon="lock.fill"
            label="App Lock"
            infoDescription="Lock the app with Face ID / Touch ID or a 4/6-digit PIN. Set require-unlock timing, and optional failed-attempt or duress erasure, under Advanced."
            showChevron
            onPress={() => router.push("/settings/app-lock" as any)}
            compact
          />
          <SettingsCard
            icon="key.fill"
            label="Show Recovery Phrase"
            infoDescription="Reveal your 12-word recovery phrase. This is the only way to restore your account on another device. Anyone with it controls your account — never share it."
            showChevron
            onPress={() => router.push("/settings/show-recovery-phrase" as any)}
            compact
          />
          {/* The signed device roster decides who can read this
              account's messages, so its owner can see it. */}
          <SettingsCard
            icon={pendingDeviceAlert ? "exclamationmark.triangle" : "lock.shield.fill"}
            iconColor={pendingDeviceAlert ? "#FF3B30" : undefined}
            label="My Devices"
            infoDescription="Every device on this list receives your messages. The list is signed by your account, so nobody can add one without your recovery phrase."
            showChevron
            onPress={() => router.push("/settings/my-devices" as any)}
            compact
          />

          <GroupHeading label="Privacy" />
          <SettingsCard
            icon="phone.down.fill"
            label="Block calls"
            infoDescription="When this is on, no one can call or video-call you — they'll just see that you're not accepting calls. Messaging still works normally. You can also stop calls from specific people from their profile."
            toggleValue={callsDisabled.enabled}
            onToggle={value => void callsDisabled.setEnabled(value)}
            toggleDisabled={callsDisabled.busy}
            compact
          />
          <SettingsCard
            icon="person.slash"
            label="Blocked Users"
            infoDescription="Manage users you've blocked. Blocked users can't message or call you, and you won't see their profile in search."
            showChevron
            onPress={() => router.push("/settings/blocked-users")}
            compact
          />
          <SettingsCard
            icon="person.2.slash"
            label="Blocked Groups"
            infoDescription="Manage groups you've blocked. Their messages won't reach you and they won't show up in your chat list."
            showChevron
            onPress={() => router.push("/settings/blocked-groups")}
            compact
          />
          {/* One setting for the whole app on this device, next to
              the other protection of what is typed and shown here. */}
          <KeyboardDictationCard />
          {/* The other half of what the keyboard does with what is typed. */}
          <KeyboardSuggestionsCard />
          {/* The composer opens a linked page while the
              text is typed; the person decides whether it may. */}
          <LinkPreviewsCard />

          <GroupHeading label="Chats" />
          <SettingsCard
            icon="bell.fill"
            label="Notifications"
            infoDescription="Off stops every notification on this phone except calls: new messages and pinned messages, message requests, group invitations, join requests to groups you manage, and Spaces that start in your groups stay quiet. Only calls and missed calls still come through."
            toggleValue={notificationsEnabled}
            onToggle={handleNotificationsToggle}
            toggleDisabled={isActioning}
            compact
          />
          {/* What a notification shows of who wrote and where (Name / Nothing). */}
          <NotificationShownCard />
          {/* The user's default background for DMs. The info copy
              spells out the scope so nobody expects it to reach groups. */}
          <DefaultDmBackgroundCard
            userId={user?.user_id}
            tier={tier}
            renderTrigger={({ open, valueLabel }) => (
              <SettingsCard
                icon="photo"
                label="Chat Background"
                value={valueLabel}
                infoDescription="Your default background for direct messages. Any single DM can be given its own background from that person's profile, and that choice always wins over this one. Groups are separate — a group's background is chosen per group by its owner or admins, and everyone in the group sees it."
                showChevron
                onPress={open}
                compact
              />
            )}
          />

          <GroupHeading label="This phone" />
          <SettingsCard
            icon="externaldrive.fill"
            label="Storage"
            infoDescription="View and manage how much device storage anchat uses for cached media. Clearing cache won't delete messages — only locally cached files."
            showChevron
            onPress={() => router.push("/settings/storage")}
            compact
          />
          <SettingsCard
            icon="checkmark.seal.fill"
            label="Permissions"
            infoDescription="See what AnChat may use on this phone — notifications, microphone, camera and saving to Photos — and turn any of them on or off in your phone's settings."
            showChevron
            onPress={() => router.push("/settings/permissions" as any)}
            compact
          />
          {/* The development build only: drains a contact's prekey pool
              to test the low-pool wake; never in a store build. */}
          {ENV.IS_DEVELOPMENT_VARIANT && (
            <SettingsCard
              icon="key.fill"
              label="Drain a contact's prekeys (testing)"
              infoDescription="Development build only. Fetches a contact's one-time prekeys without opening a session, to push their server pool below its low-water mark."
              showChevron
              onPress={() => router.push("/settings/drain-prekeys" as any)}
              compact
            />
          )}

          <GroupHeading label="About" />
          <SettingsCard
            icon="info.circle"
            label="About"
            value={`${appText} · Orama ${gatewayText}`}
            showChevron
            onPress={() =>
              showAlert("About", `App Version: ${appText}\nOrama Network: ${gatewayText}`, [
                { text: "OK" },
              ])
            }
            compact
          />
          {/* A gift code, its own screen, beside About.
              Only the APK channel and the development build offer it: the
              store builds unlock a plan through the store alone. */}
          {giftCodeEntryAllowed() && (
            <SettingsCard
              icon="gift.fill"
              label="Redeem a gift code"
              showChevron
              onPress={() => router.push("/settings/redeem-gift" as any)}
              compact
            />
          )}
          {/* Neutral company website — informational only (no price / "subscribe"
              framing), so it's store-compliant on every platform.

              It leaves the app like any other link, so it goes through the same
              handler every other link does — the "Leave AnChat?" prompt with the
              Tor hand-off. It used to call Linking.openURL directly, which is
              the one exit in the app that opened a site with no warning and no
              private option. A user who has learned that AnChat always asks
              before it hands them to a browser is entitled to that being true
              everywhere, and a second way of opening links is a second thing to
              keep correct. */}
          <SettingsCard
            icon="globe"
            label="Website"
            value={ENV.WEBSITE_URL.replace(/^https?:\/\//, "")}
            showChevron
            onPress={() => handleLinkPress(ENV.WEBSITE_URL)}
            compact
          />
          {/* The licences page of the website: AnChat's licence, the store
              exception, the third-party notices and the source. It leaves the
              app the way the website row does. */}
          <SettingsCard
            icon="doc.text"
            label="Licences"
            value="AGPL-3.0"
            showChevron
            onPress={() => handleLinkPress(`${ENV.WEBSITE_URL}/licences`)}
            compact
          />
        </View>

        {/* Account: Logout opens its sheet; Vanish last, unchanged. */}
        <View style={styles.section}>
          <MotionPressable
            style={styles.logoutButton}
            onPress={handleLogout}
            accessibilityRole="button"
          >
            <Text style={styles.logoutButtonText}>Logout</Text>
          </MotionPressable>
          <MotionPressable
            style={styles.vanishButton}
            onPress={handleDeleteAccount}
            accessibilityRole="button"
          >
            <Text style={styles.vanishButtonText}>Vanish</Text>
          </MotionPressable>
        </View>
      </Animated.ScrollView>

      {/* Loading Overlay — uses a Modal so the overlay paints ABOVE the
          tab bar / navigation as well, not just SettingsScreen content.
          Without `Modal`, an in-screen `absoluteFill` view leaves the
          tab bar / status area tappable. */}
      <LockAwareModal
        visible={isActioning || isDeletingAll || vanishFailure !== null}
        animationType="fade"
        transparent={false}
        statusBarTranslucent
        onRequestClose={() => {
          // Back closes a vanish's failure; it is swallowed while a
          // vanish/logout runs: destructive, never cancelled mid-way.
          if (vanishFailure && !isActioning) dismissVanishFailure();
        }}
      >
        {vanishFailure && !isActioning ? (
          <VanishFailurePanel
            failure={vanishFailure}
            onRetry={retryVanish}
            onClose={dismissVanishFailure}
          />
        ) : (
          <LoadingSpinner
            message={isDeletingAll ? "Deleting all data..." : (actionStatus ?? "Processing...")}
          />
        )}
      </LockAwareModal>

      {/* Shadow backdrops */}
      <LinearGradient
        colors={["rgba(0, 0, 0, 0.75)", "rgba(0, 0, 0, 0.45)", "transparent"]}
        locations={[0, 0.4, 1]}
        style={Platform.OS === "android" ? styles.headerBackdropAndroid : styles.headerBackdropIos}
        pointerEvents="none"
      />
      <LinearGradient
        colors={["transparent", "rgba(0, 0, 0, 0.45)", "rgba(0, 0, 0, 0.75)"]}
        locations={[0, 0.4, 1]}
        style={Platform.OS === "android" ? styles.footerBackdropAndroid : styles.footerBackdropIos}
        pointerEvents="none"
      />

      {/* Floating Header */}
      <GlassHeader
        title="Settings"
        showLocationStatus={true}
        locationText={locationText}
        onLocationPress={openNetworkDrawer}
        floating={true}
        // The own avatar goes into the title as the hero's scrolls under the bar; never the name.
        titleAvatar={
          user ? (
            <OwnTitleAvatar
              user={user}
              scrollY={scroll.scrollY}
              from={titleAvatarScroll.from}
              to={titleAvatarScroll.to}
            />
          ) : null
        }
      />

      <NetworkStatusDrawer
        visible={isNetworkDrawerVisible}
        onClose={closeNetworkDrawer}
        location={locationText}
      />

      {/* Log out: a sheet; it acts once it has closed (useSettingsFlow). */}
      <LogoutSheet sheet={logoutSheet} />

      {/* Bio Editor - inline overlay, NO Modal */}
      {bioEditorVisible && (
        <ScrollView
          style={[StyleSheet.absoluteFill, { zIndex: 999 }]}
          contentContainerStyle={bioEditorStyles.scrollContent}
          scrollEnabled={false}
          keyboardShouldPersistTaps="always"
        >
          <Pressable
            style={[StyleSheet.absoluteFill, bioEditorStyles.backdrop]}
            onPress={() => setBioEditorVisible(false)}
          />
          <View style={bioEditorStyles.card}>
            <View style={bioEditorStyles.header}>
              <Text style={bioEditorStyles.title}>Edit Bio</Text>
              <Pressable
                onPress={() => setBioEditorVisible(false)}
                style={bioEditorStyles.closeButton}
                hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
              >
                <IconSymbol name="xmark" size={18} color="rgba(255,255,255,0.6)" />
              </Pressable>
            </View>
            <View style={bioEditorStyles.inputWrap}>
              <PrivateTextInput
                ref={bioInputRef}
                style={bioEditorStyles.input}
                value={bioEditorText}
                onChangeText={setBioEditorText}
                multiline
                maxLength={BIO_MAX_LENGTH}
                placeholder="Write something about yourself..."
                placeholderTextColor="rgba(255,255,255,0.4)"
                autoFocus
                selectionColor="#0A84FF"
              />
              <Text style={bioEditorStyles.charCount}>
                {BIO_MAX_LENGTH - bioEditorText.length} remaining
              </Text>
            </View>
            <View style={bioEditorStyles.actions}>
              <Pressable
                style={({ pressed }) => [bioEditorStyles.cancelBtn, pressed && { opacity: 0.7 }]}
                onPress={() => setBioEditorVisible(false)}
              >
                <Text style={bioEditorStyles.cancelText}>Cancel</Text>
              </Pressable>
              <Pressable
                style={({ pressed }) => [
                  bioEditorStyles.saveBtn,
                  !hasBioChanges && bioEditorStyles.saveBtnDisabled,
                  pressed && hasBioChanges && { opacity: 0.8 },
                ]}
                onPress={handleBioEditorSave}
                disabled={!hasBioChanges}
              >
                <Text
                  style={[
                    bioEditorStyles.saveText,
                    !hasBioChanges && bioEditorStyles.saveTextDisabled,
                  ]}
                >
                  Save
                </Text>
              </Pressable>
            </View>
          </View>
        </ScrollView>
      )}

      {/* Username Editor - inline overlay */}
      {usernameEditorVisible && (
        <ScrollView
          style={[StyleSheet.absoluteFill, { zIndex: 999 }]}
          contentContainerStyle={bioEditorStyles.scrollContent}
          scrollEnabled={false}
          keyboardShouldPersistTaps="always"
        >
          <Pressable
            style={[StyleSheet.absoluteFill, bioEditorStyles.backdrop]}
            onPress={() => !usernameSaving && setUsernameEditorVisible(false)}
          />
          <View style={bioEditorStyles.card}>
            <View style={bioEditorStyles.header}>
              <Text style={bioEditorStyles.title}>Edit Username</Text>
              <Pressable
                onPress={() => !usernameSaving && setUsernameEditorVisible(false)}
                style={bioEditorStyles.closeButton}
                hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
              >
                <IconSymbol name="xmark" size={18} color="rgba(255,255,255,0.6)" />
              </Pressable>
            </View>
            <View style={bioEditorStyles.inputWrap}>
              <PrivateTextInput
                ref={usernameInputRef}
                style={[bioEditorStyles.input, { minHeight: 48, maxHeight: 48 }]}
                value={usernameEditorText}
                onChangeText={setUsernameEditorText}
                maxLength={32}
                placeholder="Your username"
                placeholderTextColor="rgba(255,255,255,0.4)"
                autoFocus
                autoCapitalize="none"
                noSuggestions
                selectionColor="#0A84FF"
                editable={!usernameSaving}
              />
              <Text style={bioEditorStyles.charCount}>
                {32 - usernameEditorText.length} remaining
              </Text>
            </View>
            {usernameAvailability.status === "checking" ? (
              <Text style={[bioEditorStyles.usernameWarning, { color: "rgba(255,255,255,0.6)" }]}>
                Checking...
              </Text>
            ) : usernameAvailability.status === "available" ? (
              <Text style={[bioEditorStyles.usernameWarning, { color: theme.colors.success }]}>
                ✓ Available
              </Text>
            ) : usernameAvailability.status === "granted" ? (
              <Text style={[bioEditorStyles.usernameWarning, { color: theme.colors.success }]}>
                ✓ {USERNAME_AVAILABILITY_TEXT.granted}
              </Text>
            ) : usernameAvailability.status === "invalid" ||
              usernameAvailability.status === "taken" ||
              usernameAvailability.status === "reserved" ||
              usernameAvailability.status === "check-failed" ? (
              <Text style={[bioEditorStyles.usernameWarning, { color: theme.colors.error }]}>
                {USERNAME_AVAILABILITY_TEXT[usernameAvailability.status]}
              </Text>
            ) : null}
            <View style={bioEditorStyles.actions}>
              <Pressable
                style={({ pressed }) => [bioEditorStyles.cancelBtn, pressed && { opacity: 0.7 }]}
                onPress={() => setUsernameEditorVisible(false)}
                disabled={usernameSaving}
              >
                <Text style={bioEditorStyles.cancelText}>Cancel</Text>
              </Pressable>
              <Pressable
                style={({ pressed }) => [
                  bioEditorStyles.saveBtn,
                  (!hasUsernameChanges || usernameSaving) && bioEditorStyles.saveBtnDisabled,
                  pressed && hasUsernameChanges && !usernameSaving && { opacity: 0.8 },
                ]}
                onPress={handleUsernameEditorSave}
                disabled={!hasUsernameChanges || usernameSaving}
              >
                <Text
                  style={[
                    bioEditorStyles.saveText,
                    (!hasUsernameChanges || usernameSaving) && bioEditorStyles.saveTextDisabled,
                  ]}
                >
                  {usernameSaving ? "Checking..." : "Save"}
                </Text>
              </Pressable>
            </View>
          </View>
        </ScrollView>
      )}

      {/* Name Editor - inline overlay */}
      {nameEditorVisible && (
        <ScrollView
          style={[StyleSheet.absoluteFill, { zIndex: 999 }]}
          contentContainerStyle={bioEditorStyles.scrollContent}
          scrollEnabled={false}
          keyboardShouldPersistTaps="always"
        >
          <Pressable
            style={[StyleSheet.absoluteFill, bioEditorStyles.backdrop]}
            onPress={() => setNameEditorVisible(false)}
          />
          <View style={bioEditorStyles.card}>
            <View style={bioEditorStyles.header}>
              <Text style={bioEditorStyles.title}>Edit Name</Text>
              <Pressable
                onPress={() => setNameEditorVisible(false)}
                style={bioEditorStyles.closeButton}
                hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
              >
                <IconSymbol name="xmark" size={18} color="rgba(255,255,255,0.6)" />
              </Pressable>
            </View>
            <View style={bioEditorStyles.inputWrap}>
              <PrivateTextInput
                ref={nameInputRef}
                style={[bioEditorStyles.input, { minHeight: 48, maxHeight: 48 }]}
                value={nameEditorText}
                onChangeText={setNameEditorText}
                maxLength={32}
                placeholder="Your display name"
                placeholderTextColor="rgba(255,255,255,0.4)"
                autoFocus
                autoCapitalize="words"
                selectionColor="#0A84FF"
              />
              <Text style={bioEditorStyles.charCount}>{32 - nameEditorText.length} remaining</Text>
            </View>
            <View style={bioEditorStyles.actions}>
              <Pressable
                style={({ pressed }) => [bioEditorStyles.cancelBtn, pressed && { opacity: 0.7 }]}
                onPress={() => setNameEditorVisible(false)}
              >
                <Text style={bioEditorStyles.cancelText}>Cancel</Text>
              </Pressable>
              <Pressable
                style={({ pressed }) => [
                  bioEditorStyles.saveBtn,
                  !hasNameChanges && bioEditorStyles.saveBtnDisabled,
                  pressed && hasNameChanges && { opacity: 0.8 },
                ]}
                onPress={handleNameEditorSave}
                disabled={!hasNameChanges}
              >
                <Text
                  style={[
                    bioEditorStyles.saveText,
                    !hasNameChanges && bioEditorStyles.saveTextDisabled,
                  ]}
                >
                  Save
                </Text>
              </Pressable>
            </View>
          </View>
        </ScrollView>
      )}
    </View>
  );
}

/** A group's heading in the settings list. */
function GroupHeading({ label }: { label: string }) {
  const { theme } = useTheme();
  return (
    <Text
      style={[groupStyles.heading, { color: theme.colors.textSecondary }]}
      accessibilityRole="header"
    >
      {label}
    </Text>
  );
}

const groupStyles = StyleSheet.create({
  heading: {
    fontSize: 13,
    fontWeight: "700",
    letterSpacing: 0.4,
    marginTop: 18,
    marginBottom: 8,
    paddingLeft: 4,
  },
});

const bioEditorStyles = StyleSheet.create({
  scrollContent: {
    flexGrow: 1,
    justifyContent: "center",
    alignItems: "center",
    paddingHorizontal: 24,
    paddingBottom: 160,
  },
  backdrop: {
    backgroundColor: "rgba(0, 0, 0, 0.7)",
    zIndex: 0,
  },
  card: {
    width: "100%",
    maxWidth: 400,
    backgroundColor: "rgba(30, 30, 30, 0.95)",
    borderRadius: 20,
    borderWidth: 1,
    borderColor: "rgba(255, 255, 255, 0.1)",
    overflow: "hidden",
    zIndex: 1,
  },
  header: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingHorizontal: 20,
    paddingTop: 18,
    paddingBottom: 12,
  },
  title: {
    fontSize: 17,
    fontWeight: "600",
    color: "#FFFFFF",
  },
  closeButton: {
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: "rgba(255, 255, 255, 0.1)",
    justifyContent: "center",
    alignItems: "center",
  },
  inputWrap: {
    paddingHorizontal: 20,
    paddingBottom: 12,
  },
  input: {
    backgroundColor: "rgba(255, 255, 255, 0.08)",
    borderRadius: 12,
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 14,
    fontSize: 16,
    color: "#FFFFFF",
    minHeight: 100,
    maxHeight: 200,
    textAlignVertical: "top",
  },
  charCount: {
    fontSize: 12,
    fontWeight: "500",
    color: "rgba(255,255,255,0.4)",
    textAlign: "right",
    marginTop: 6,
  },
  usernameWarning: {
    fontSize: 12.5,
    lineHeight: 18,
    color: "#FFAA00",
    // Matches `inputWrap` so the warning lines up with the field it is about —
    // it sits outside that wrapper, so it has to supply the inset itself.
    paddingHorizontal: 20,
    // inputWrap already contributes paddingBottom: 12 above this.
    marginTop: 2,
    marginBottom: 6,
  },
  actions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 12,
    paddingHorizontal: 20,
    paddingBottom: 18,
  },
  cancelBtn: {
    paddingHorizontal: 20,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: "rgba(255, 255, 255, 0.1)",
  },
  cancelText: {
    fontSize: 15,
    fontWeight: "600",
    color: "rgba(255, 255, 255, 0.8)",
  },
  saveBtn: {
    paddingHorizontal: 24,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: "#0A84FF",
  },
  saveBtnDisabled: {
    backgroundColor: "rgba(10, 132, 255, 0.3)",
  },
  saveText: {
    fontSize: 15,
    fontWeight: "600",
    color: "#FFFFFF",
  },
  saveTextDisabled: {
    color: "rgba(255, 255, 255, 0.4)",
  },
});
