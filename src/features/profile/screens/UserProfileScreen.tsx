/**
 * User Profile Screen
 * Displays detailed user profile information including bio, wallet, status, etc.
 */

import { reportHref } from "@/features/reports/reportRoute";
import { useSubscription, getTierColor } from "@/features/subscription";
import { useConversationsContext } from "@/contexts/ConversationsContext";
import { useUsersContext } from "@/contexts/UsersContext";
import { useBlockedUsers, useWallets } from "@/presentation/hooks";
import { useConversationMute, MUTE_DURATIONS } from "@/presentation/hooks/useConversationMute";
import { ChatBackgroundRow } from "@/features/chats/backgrounds/ChatBackgroundRow";
import { useTheme } from "@/ui/theme";
import { usePeerTrust } from "@/presentation/hooks/usePeerTrust";
import { verificationRowLabel, verificationRowTint } from "@/features/profile/safetyNumberMessages";
import { IconSymbol, UserAvatar, AvatarViewer, InnerGlassHeader } from "@/ui";
import { headerTopInset } from "@/ui/headerTopInset";
import type { IconSymbolName } from "@/ui/IconSymbol/IconSymbol";
import { AnimatedStarsBackground } from "@/ui/AnimatedStarsBackground/AnimatedStarsBackground";
import { Pressable } from "@/ui/motion";
import {
  ProfileTitlePanel,
  TITLE_AVATAR_SIZE,
  titleAvatarRange,
  useProfileScroll,
} from "@/ui/ProfileIdentityCard";
import {
  ProfileCoverActions,
  HERO_AVATAR_EXTENT,
  HERO_AVATAR_OVERLAP,
  ProfileCoverHero,
  TierTick,
  type ProfileCoverButton,
} from "@/ui/ProfileCover";
import { useAuthUser } from "@/shared/hooks";
import { useClipboard } from "@/shared/hooks/useClipboard";
import { useCallBlock } from "../hooks/useCallBlock";
import { useTouchRevealContext } from "@/features/touchReveal/TouchRevealProvider";
import { FriendSharedTabs } from "../components/FriendSharedTabs";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import { Stack, useLocalSearchParams } from "expo-router";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { exitToTabs } from "@/shared/navigation/exitToTabs";
import React, { useCallback, useMemo, useRef } from "react";
import Animated from "react-native-reanimated";
import Constants from "expo-constants";

// Check if running in Expo Go (calling features require development build)
const isExpoGo = Constants.appOwnership === "expo";
import { StyleSheet, Switch, Text, View } from "react-native";
import { showAlert } from "@/shared/alert";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useBlockUser } from "../hooks/useBlockUser";
import { useConversationStarter } from "../hooks/useConversationStarter";
import { useProfileData } from "../hooks/useProfileData";
import {
  isDeletedUser,
  peerDisplayName,
  verifiedHandle,
  knownPeerName,
} from "@/shared/formatters/userDisplay";
import { useState } from "react";
import { startOneToOneCall } from "@/features/calls/startOneToOneCall";
import { useVerifiedHandles } from "@/presentation/hooks/useVerifiedHandles";
import { resolveUserAvatarInfo } from "@/shared/avatarContext";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { logger } from "@/infrastructure/logger";
import { clearOwnDmMessages, ownClearableDmMessageIds } from "@/core/use-cases/dm/clearDm";

// Check if device supports liquid glass effects
const supportsGlass = isLiquidGlassAvailable();

const Spacing = {
  horizontal: 20,
  vertical: 24,
};

export default function UserProfileScreen() {
  const { id, fromConversation } = useLocalSearchParams<{
    id: string;
    fromConversation?: string;
  }>();
  const router = useGuardedRouter();
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const { userId } = useAuthUser();
  const profileUserId = id as string;
  // Read-only: the local trust state for the row's label. The screen it opens
  // is what actually refreshes from the network.
  const { trust: peerTrust } = usePeerTrust(profileUserId);

  // The users context
  const { findById: getUserById, users: warmUsers } = useUsersContext();

  // Warm-cache seed: the user we're opening is almost always already in
  // UsersContext (the chat we came from rendered them), so we can paint their
  // avatar/name instantly instead of waiting on the async local read.
  const seededUser = useMemo(
    () => warmUsers.find(u => u.user_id === profileUserId) ?? null,
    [warmUsers, profileUserId],
  );

  const { createConversation, findDirectConversation, deleteConversation, conversations } =
    useConversationsContext();

  // Warm friendship seed: if we navigated here from an ACTIVE direct chat, that
  // conversation IS the DM with this user — so the friendship (canViewProfile)
  // is known synchronously and the profile can render its final layout from
  // frame 1 without a content→restricted (or chrome→content) flash.
  const seededConversation = useMemo(() => {
    if (!fromConversation) return null;
    const conv = conversations.find(c => c.conversation_id === fromConversation);
    if (conv && conv.conversation_type === "DIRECT" && conv.status === "ACTIVE") {
      return { conversation_id: conv.conversation_id, status: conv.status };
    }
    return null;
  }, [conversations, fromConversation]);
  const { getWallets } = useWallets();
  const { blockUser, unblockUser, isUserBlocked, isUserBlockedByOther } = useBlockedUsers({
    userId: userId || "",
    enableRealtime: true,
  });

  const isDark = true;

  // Import new hooks
  // existingConversation (the friendship) is resolved INSIDE useProfileData under
  // the same `isLoading`, so the restricted view never renders against a
  // not-yet-resolved value (the old "Profile Restricted" flash).
  const { user, wallets, existingConversation, isLoading, isBlocked, setIsBlocked } =
    useProfileData(
      profileUserId,
      userId,
      getUserById,
      getWallets,
      isUserBlocked,
      findDirectConversation,
      seededUser,
      seededConversation,
    );

  // The `@handle` below is drawn only once the server confirmed it.
  useVerifiedHandles([user]);

  const { handleStartChat, isStarting } = useConversationStarter(
    userId,
    user,
    findDirectConversation,
    createConversation,
    fromConversation,
  );

  const isCurrentUser = userId === profileUserId;

  // "Invisible when blocked": if this user has blocked ME, their profile must
  // appear non-existent (same view as a deleted/unknown user) — the blocked
  // party can't see the blocker. One-directional: the blocker is NOT gated here
  // (they keep profile access to unblock). Mirrors the chats/friends list hide.
  const blockedByThisUser = !isCurrentUser && isUserBlockedByOther(profileUserId);

  // Call initiation handler. One start at a time from this screen (a double tap is one call).
  const callStartingRef = useRef(false);
  const handleCall = useCallback(
    async (callType: "AUDIO" | "VIDEO") => {
      // Check if running in Expo Go
      if (isExpoGo) {
        showAlert(
          "Development Build Required",
          "Voice and video calls require a development build. Please create a dev build to use calling features.",
        );
        return;
      }

      if (!existingConversation || !userId || !profileUserId) {
        showAlert("Cannot Call", "You can only call friends you have a conversation with.");
        return;
      }

      if (callStartingRef.current) return;
      callStartingRef.current = true;
      try {
        // The one starter every call entry point uses: the call, its
        // screen keyed on the call, and a refusal said.
        await startOneToOneCall(
          {
            peerId: profileUserId,
            conversationId: existingConversation.conversation_id,
            kind: callType,
          },
          router,
        );
      } finally {
        callStartingRef.current = false;
      }
    },
    [existingConversation, userId, profileUserId, router],
  );

  const { handleBlockAction } = useBlockUser(
    userId,
    profileUserId,
    isCurrentUser,
    isBlocked,
    setIsBlocked,
    blockUser,
    unblockUser,
    // Navigate to chats after blocking (pop to the existing tabs root,
    // not a duplicate (tabs) — UserProfile is pushed on top of the tabs here).
    () => exitToTabs(router),
    user ? peerDisplayName(user) : undefined,
  );

  // Mute functionality for direct conversations
  const { isMuted, mute, unmute } = useConversationMute({
    conversationId: existingConversation?.conversation_id || "",
    userId: userId || "",
  });

  const handleDeleteConversation = useCallback(async () => {
    showAlert(
      "Delete Friend",
      "Are you sure about that? This action will remove the conversation and the friend.",
      [
        {
          text: "Cancel",
          style: "cancel",
        },
        {
          text: "Delete",
          style: "destructive",
          onPress: async () => {
            try {
              const conversation = await findDirectConversation(userId || "", profileUserId);
              if (conversation && conversation.conversation_id) {
                await deleteConversation(conversation.conversation_id);
                showAlert("Success", "Friend and conversation deleted.", [
                  {
                    text: "OK",
                    // Pop to the existing tabs root, not a duplicate (tabs).
                    onPress: () => exitToTabs(router),
                  },
                ]);
              } else {
                showAlert("Info", "No conversation found to delete.");
              }
            } catch (error) {
              console.error("Error deleting conversation:", error);
              showAlert("Error", "Failed to delete conversation.");
            }
          },
        },
      ],
    );
  }, [userId, profileUserId, findDirectConversation, deleteConversation, router]);

  // Clear chat: every message I sent here, with its files, deleted
  // for everyone — the peer's messages stay. Queued like every write.
  const handleClearChat = useCallback(async () => {
    const conversationId = existingConversation?.conversation_id;
    if (!conversationId || !userId) return;
    const infra = getLocalFirstInfra();
    const count = (await ownClearableDmMessageIds(infra.db, conversationId, userId)).length;
    if (count === 0) {
      showAlert("Clear chat", "You have no messages in this chat to delete.");
      return;
    }
    const noun = count === 1 ? "message" : "messages";
    showAlert(
      "Clear chat",
      `Delete ${count} ${noun} you sent, for everyone? Their messages stay. This cannot be undone.`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Delete",
          style: "destructive",
          onPress: async () => {
            try {
              await clearOwnDmMessages(
                { conversationId, userId },
                {
                  db: infra.db,
                  messageRepo: infra.messageRepo,
                  outbox: infra.outboxRepo,
                  discardSealed: infra.discardSealedAttachments,
                },
              );
            } catch (error) {
              logger.error("dm.clear.failed", error);
              showAlert("Error", "Could not clear the chat.");
            }
          },
        },
      ],
    );
  }, [existingConversation?.conversation_id, userId]);

  const { copyToClipboard } = useClipboard();

  // Resolve tier (Premium / VIP) for the profile user — Free → no badge/tint
  const { tier: profileTier } = useSubscription(profileUserId);

  const { tier: myTier } = useSubscription(userId ?? "");
  // Per-peer call block state + toggle (the row sits under Mute Notifications).
  const { isCallBlocked, toggleCallBlock } = useCallBlock(userId, profileUserId);

  // Avatar preview state
  const [showAvatarViewer, setShowAvatarViewer] = useState(false);

  // The key that opens a custom user avatar: the canonical `users.avatar_encryption_key` column.
  const userAvatarInfo = useMemo(() => resolveUserAvatarInfo(user), [user]);

  const tierAccent = getTierColor(profileTier);
  const tierLabel = profileTier === "VIP" ? "VIP" : profileTier === "PREMIUM" ? "Premium" : null;
  // The avatar's ring names the tier: while Touch Reveal covers the tier (its name,
  // shielded as an image), the ring stays neutral, as the shielded ring always did.
  const shieldsOn = useTouchRevealContext()?.enabled === true;
  const cardAccent = shieldsOn ? null : tierAccent;
  // The profile's scroll: the cover stretches and darkens, the avatar and name come into the bar.
  // the cover, from the top of the screen: the back button sits on it.
  const coverHeight = insets.top + 150;
  // The title panel comes in while the hero's avatar passes under the bar (the back button's
  // row: headerTopInset, a 44-point button, 8 under it), as the own profile's does.
  const titleAvatarScroll = titleAvatarRange(
    coverHeight - HERO_AVATAR_OVERLAP,
    HERO_AVATAR_EXTENT,
    headerTopInset(insets.top) + 52,
  );
  // A scroll stopping inside that range settles at its nearer end; a page too short to finish
  // it settles back, the hero in full.
  const scroll = useProfileScroll(titleAvatarScroll);

  const joinedLabel =
    user?.created_at && !isNaN(new Date(user.created_at).getTime())
      ? new Date(user.created_at).toLocaleDateString("en-US", { month: "long", year: "numeric" })
      : null;

  const handleMuteToggle = () => {
    if (isMuted) {
      unmute();
    } else {
      showAlert("Mute Notifications", "Choose how long to mute this conversation", [
        ...MUTE_DURATIONS.map(duration => ({
          text: duration.label,
          onPress: () => mute(duration),
        })),
        { text: "Cancel", style: "cancel" as const },
      ]);
    }
  };

  const renderSettingsRow = ({
    icon,
    label,
    onPress,
    iconColor,
    textColor,
    showChevron = true,
    toggle,
  }: {
    icon: IconSymbolName;
    label: string;
    onPress: () => void;
    iconColor?: string;
    textColor?: string;
    showChevron?: boolean;
    // When present, the row renders a trailing Switch instead of a chevron. The
    // whole row stays tappable (tap === flip), so the hit target is the full row.
    toggle?: { value: boolean; onValueChange: (next: boolean) => void };
  }) => {
    const tint = iconColor || theme.colors.textSecondary;
    return (
      <Pressable
        feedback="overlay"
        style={styles.settingsRow}
        onPress={toggle ? () => toggle.onValueChange(!toggle.value) : onPress}
        accessibilityRole={toggle ? "switch" : "button"}
        accessibilityState={toggle ? { checked: toggle.value } : undefined}
      >
        <View style={[styles.settingsIconTile, { backgroundColor: `${tint}22` }]}>
          <IconSymbol name={icon} size={16} color={tint} />
        </View>
        <Text style={[styles.settingsRowText, { color: textColor || theme.colors.text }]}>
          {label}
        </Text>
        {toggle ? (
          <Switch
            value={toggle.value}
            onValueChange={toggle.onValueChange}
            trackColor={{ false: theme.colors.border, true: theme.colors.primary }}
            // Off-white thumb (app-wide Switch convention). theme.colors.background
            // is near-black in the dark theme → invisible thumb on Android, which
            // renders thumbColor literally (iOS tints it, so iOS looked fine).
            thumbColor="#f4f3f4"
            ios_backgroundColor={theme.colors.border}
          />
        ) : (
          showChevron && (
            <IconSymbol name="chevron.right" size={14} color={theme.colors.textSecondary} />
          )
        )}
      </Pressable>
    );
  };

  // Local-first: do NOT block the whole screen on a centered spinner over
  // local-SQLite reads (getUserById/getWallets/findDirectConversation resolve in
  // a few ms). Paint the screen chrome (background + stars + back button)
  // IMMEDIATELY so navigation feels instant — like GroupProfileScreen — and let
  // the body hydrate underneath. The main-vs-restricted decision below still
  // waits for `isLoading` (friendship resolution), so the "Profile Restricted"
  // flash fixed in bbd2a41 cannot return; only the chrome shows during the gap.
  // Cold (un-seeded) open only: brief screen chrome while the local reads
  // resolve — no centered spinner. When we navigated from a warm chat the user
  // + friendship are seeded, so isLoading is already false here and we paint the
  // real layout directly (no loading phase, no flash) — like GroupProfileScreen.
  if (isLoading) {
    return (
      <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
        <Stack.Screen options={{ headerShown: false }} />
        <AnimatedStarsBackground />
        <InnerGlassHeader
          title="Profile"
          onBackPress={() => (router.canGoBack() ? router.back() : router.replace("/(tabs)"))}
        />
      </View>
    );
  }

  // A vanished/deleted account is inaccessible: render the same "no longer
  // exists" state — this blocks all profile actions AND avoids rendering the raw
  // "[deleted]" / "deleted_<uid>" name + "[D" avatar of a purged user.
  if (!user || blockedByThisUser || isDeletedUser(user)) {
    return (
      <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
        <Stack.Screen options={{ headerShown: false }} />
        <AnimatedStarsBackground />
        <View style={styles.errorContainer}>
          <IconSymbol name="person.slash" size={60} color={theme.colors.textSecondary} />
          <Text style={[styles.errorTitle, { color: theme.colors.text }]}>User not found</Text>
          <Text style={[styles.errorSubtitle, { color: theme.colors.textSecondary }]}>
            This user may have been deleted or doesn't exist.
          </Text>
          <Pressable
            accessibilityRole="button"
            style={[styles.errorBackButton, { backgroundColor: theme.colors.primary }]}
            onPress={() => {
              if (router.canGoBack()) {
                router.back();
              } else {
                router.replace("/(tabs)");
              }
            }}
          >
            <Text style={styles.errorBackButtonText}>Go Back</Text>
          </Pressable>
        </View>
        <InnerGlassHeader
          title="Profile"
          onBackPress={() => (router.canGoBack() ? router.back() : router.replace("/(tabs)"))}
        />
      </View>
    );
  }

  // Check if user can view this profile (must be current user or friends with ACTIVE status)
  // PENDING_ACCEPTANCE status means message request not yet accepted - profile should be restricted
  const canViewProfile =
    isCurrentUser || (existingConversation !== null && existingConversation.status === "ACTIVE");

  // Show restricted view if not friends
  if (!canViewProfile && !isLoading) {
    return (
      <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
        <Stack.Screen options={{ headerShown: false }} />
        <AnimatedStarsBackground />
        {/* Restricted Profile Message */}
        <View style={styles.restrictedContainer}>
          <IconSymbol name="lock.fill" size={60} color={theme.colors.textSecondary} />
          <Text style={[styles.restrictedTitle, { color: theme.colors.text }]}>
            Profile Restricted
          </Text>
          <Text style={[styles.restrictedMessage, { color: theme.colors.textSecondary }]}>
            You can only view profiles of your friends.
          </Text>
          <Pressable
            accessibilityRole="button"
            style={[styles.restrictedBackButton, { backgroundColor: theme.colors.primary }]}
            onPress={() => router.back()}
          >
            <Text style={styles.restrictedBackButtonText}>Go Back</Text>
          </Pressable>
        </View>
        <InnerGlassHeader title="Profile" onBackPress={() => router.back()} />
      </View>
    );
  }

  const verified = peerTrust.status.kind === "verified";
  const handle = verifiedHandle(user);

  // Message, then Call, Video and Search as round buttons: the app's colours.
  const actions: ProfileCoverButton[] = isCurrentUser
    ? []
    : [
        {
          key: "message",
          // The same outlined pill as Call and Video, its icon blue beside their
          // green and violet.
          kind: "pill",
          icon: "bubble.right.fill",
          label: "Message",
          color: "#3B82F6",
          onPress: handleStartChat,
          busy: isStarting,
        },
        {
          key: "call",
          // Labelled and as wide as Message: the three share the row.
          kind: "pill",
          icon: "phone.fill",
          label: "Call",
          color: "#10B981",
          onPress: () => void handleCall("AUDIO"),
          disabled: !existingConversation,
        },
        {
          key: "video",
          // Labelled and as wide as Message: the three share the row.
          kind: "pill",
          icon: "video.fill",
          label: "Video",
          color: "#8B5CF6",
          onPress: () => void handleCall("VIDEO"),
          disabled: !existingConversation,
        },
      ];

  const smallAvatar = (
    <UserAvatar
      avatarUrl={user.profile_picture_url}
      size={TITLE_AVATAR_SIZE}
      displayName={knownPeerName(user) ?? undefined}
      showBadge={false}
      userId={user.user_id}
      encryptionKey={userAvatarInfo.encryptionKey}
      isUserAvatar={userAvatarInfo.isCustom}
    />
  );

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <Stack.Screen options={{ headerShown: false }} />
      {isDark && <AnimatedStarsBackground />}

      <Animated.ScrollView
        ref={scroll.scrollRef}
        onScroll={scroll.onScroll}
        scrollEventThrottle={16}
        style={styles.scrollView}
        contentContainerStyle={styles.scrollContent}
        onLayout={scroll.onLayout}
        onContentSizeChange={scroll.onContentSizeChange}
        showsVerticalScrollIndicator={false}
      >
        {/* The cover from the person's own picture, the avatar in its tier ring, the
            name, handle, tier and bio; every one of them inside its shield. */}
        <ProfileCoverHero
          testID="friend-profile-card"
          scroll={scroll}
          coverHeight={coverHeight}
          avatarCollapse={{ ...titleAvatarScroll, toSize: TITLE_AVATAR_SIZE }}
          source={{
            avatarUrl: user.profile_picture_url,
            displayName: knownPeerName(user) ?? undefined,
            userId: user.user_id,
            encryptionKey: userAvatarInfo.encryptionKey,
            isUserAvatar: userAvatarInfo.isCustom,
          }}
          onAvatarPress={user.profile_picture_url ? () => setShowAvatarViewer(true) : undefined}
          name={peerDisplayName(user)}
          nameAdornment={
            <>
              <TierTick color={tierAccent} />
              {verified ? (
                <Pressable
                  feedback="opacity"
                  hitSlop={8}
                  onPress={() => router.push(`/profile/verify/${profileUserId}`)}
                  accessibilityRole="button"
                  accessibilityLabel="Verified"
                  accessibilityHint="Opens the safety number"
                >
                  {/* The safety number verified: a lock, apart from the tier's seal. */}
                  <IconSymbol name="lock.shield.fill" size={18} color={theme.colors.success} />
                </Pressable>
              ) : null}
            </>
          }
          handle={handle}
          onHandlePress={
            handle !== null
              ? () => copyToClipboard(handle, "Username copied to clipboard")
              : undefined
          }
          tierLabel={tierLabel}
          accentColor={cardAccent}
          bio={user.bio || null}
          meta={joinedLabel ? `Joined ${joinedLabel}` : null}
        >
          {!isCurrentUser && (
            <ProfileCoverActions testID="friend-profile-actions" buttons={actions} />
          )}
        </ProfileCoverHero>

        <View style={styles.afterHero} />

        {/* What you share: Media / Files / Groups, from this phone alone. */}
        {!isCurrentUser && (
          <FriendSharedTabs
            conversationId={existingConversation?.conversation_id ?? null}
            myUserId={userId ?? null}
            peerUserId={profileUserId}
            // dismissTo, not push: back to the group's chat when it is already open below
            // (a member's profile opened from it), never a second live copy.
            onOpenGroup={groupId => router.dismissTo(`/chat/${groupId}` as any)}
          />
        )}

        {/* Settings for this chat */}
        {!isCurrentUser &&
          (() => {
            const listInner = (
              <View style={styles.groupedList}>
                {/* Chat background — private to this viewer.
                    Rendered through renderSettingsRow so it is visually the
                    same row as Mute below it. */}
                {existingConversation && (
                  <>
                    <ChatBackgroundRow
                      conversationId={existingConversation.conversation_id}
                      scope="DM"
                      tier={myTier}
                      renderTrigger={({ open }) =>
                        renderSettingsRow({
                          icon: "photo",
                          label: "Chat background",
                          onPress: open,
                          iconColor: "#9CA3AF",
                        })
                      }
                    />
                    <View style={styles.rowDivider} />
                  </>
                )}
                {existingConversation && (
                  <>
                    {renderSettingsRow({
                      icon: isMuted ? "bell.slash.fill" : "bell.fill",
                      label: isMuted ? "Unmute notifications" : "Mute notifications",
                      onPress: handleMuteToggle,
                      iconColor: isMuted ? "#10B981" : "#9CA3AF",
                    })}
                    <View style={styles.rowDivider} />
                  </>
                )}

                {/* Per-peer "Block calls": every tier may block.
                    Always rendered for a friend, a switch on the DB-backed
                    block state. Server enforces for any caller. */}
                {renderSettingsRow({
                  icon: "phone.down.fill",
                  label: "Block calls",
                  onPress: () => {},
                  iconColor: isCallBlocked ? "#FF9F0A" : "#9CA3AF",
                  toggle: {
                    value: isCallBlocked,
                    onValueChange: () => void toggleCallBlock(),
                  },
                })}
                <View style={styles.rowDivider} />

                {/* Key verification. */}
                {renderSettingsRow({
                  icon: verified ? "lock.shield.fill" : "shield.fill",
                  label: verificationRowLabel(peerTrust.status),
                  onPress: () => router.push(`/profile/verify/${profileUserId}`),
                  iconColor: verificationRowTint(peerTrust.status),
                })}
                <View style={styles.rowDivider} />

                {renderSettingsRow({
                  icon: "hand.raised.fill",
                  label: isBlocked ? "Unblock friend" : "Block friend",
                  onPress: handleBlockAction,
                  iconColor: isBlocked ? "#34C759" : "#FF3B30",
                  textColor: isBlocked ? "#34C759" : "#FF3B30",
                })}
                <View style={styles.rowDivider} />
                {/* Report this person to AnChat. */}
                {renderSettingsRow({
                  icon: "exclamationmark.triangle",
                  label: "Report",
                  onPress: () =>
                    router.push(reportHref({ kind: "user", id: profileUserId }) as never),
                  iconColor: "#FF3B30",
                  textColor: "#FF3B30",
                })}
              </View>
            );
            return (
              <View style={styles.section}>
                <Text style={[styles.sectionTitle, { color: theme.colors.textSecondary }]}>
                  Settings for this chat
                </Text>
                {supportsGlass ? (
                  <GlassView
                    style={styles.groupedListGlass}
                    glassEffectStyle="regular"
                    tintColor="dark"
                  >
                    {listInner}
                  </GlassView>
                ) : (
                  <View
                    style={[
                      styles.groupedListGlass,
                      {
                        backgroundColor: "rgba(255, 255, 255, 0.06)",
                        borderColor: theme.colors.border,
                        borderWidth: 1,
                      },
                    ]}
                  >
                    {listInner}
                  </View>
                )}
              </View>
            );
          })()}

        {/* Clear chat — my messages, for everyone */}
        {!isCurrentUser && existingConversation && (
          <View style={styles.section}>
            <Pressable
              onPress={() => void handleClearChat()}
              accessibilityRole="button"
              style={styles.deleteCard}
            >
              <IconSymbol name="bubble.left.fill" size={18} color="#FF3B30" />
              <Text style={styles.deleteCardText}>Clear chat</Text>
            </Pressable>
          </View>
        )}

        {/* Delete friend — standalone danger row */}
        {!isCurrentUser && existingConversation && (
          <View style={styles.section}>
            <Pressable
              onPress={handleDeleteConversation}
              accessibilityRole="button"
              haptic="warning"
              style={styles.dangerCard}
            >
              <IconSymbol name="trash.fill" size={18} color="#FF3B30" />
              <Text style={styles.dangerCardText}>Delete friend</Text>
            </Pressable>
          </View>
        )}
      </Animated.ScrollView>

      {/* The bar stays transparent: no black gradient behind it; the
          back button sits on the cover. */}
      <InnerGlassHeader
        title="Profile"
        overCover
        coverTitle={
          <ProfileTitlePanel
            avatar={smallAvatar}
            name={peerDisplayName(user)}
            scrollY={scroll.scrollY}
            from={titleAvatarScroll.from}
            to={titleAvatarScroll.to}
          />
        }
        onBackPress={() => (router.canGoBack() ? router.back() : router.replace("/(tabs)"))}
      />
      {/* Avatar Preview Modal */}
      <AvatarViewer
        visible={showAvatarViewer}
        onClose={() => setShowAvatarViewer(false)}
        uri={user.profile_picture_url || undefined}
        encryptionKey={userAvatarInfo.encryptionKey}
        userId={user.user_id}
        isUserAvatar={userAvatarInfo.isCustom}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  errorContainer: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    padding: 40,
    gap: 16,
  },
  errorTitle: {
    fontSize: 22,
    fontWeight: "700",
    marginTop: 12,
  },
  errorSubtitle: {
    fontSize: 16,
    textAlign: "center",
    lineHeight: 22,
  },
  errorBackButton: {
    marginTop: 24,
    paddingHorizontal: 32,
    paddingVertical: 14,
    borderRadius: 12,
  },
  errorBackButtonText: {
    color: "#000000",
    fontSize: 16,
    fontWeight: "600",
  },
  restrictedContainer: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    padding: 40,
    gap: 16,
  },
  restrictedTitle: {
    fontSize: 22,
    fontWeight: "700",
    marginTop: 12,
  },
  restrictedMessage: {
    fontSize: 16,
    textAlign: "center",
    lineHeight: 22,
  },
  restrictedBackButton: {
    marginTop: 24,
    paddingHorizontal: 32,
    paddingVertical: 14,
    borderRadius: 12,
  },
  restrictedBackButtonText: {
    color: "#000000",
    fontSize: 16,
    fontWeight: "600",
  },
  scrollView: {
    flex: 1,
  },
  scrollContent: {
    paddingBottom: 100,
  },
  // Between the hero's buttons and the shared tabs.
  afterHero: {
    height: 20,
  },
  section: {
    paddingHorizontal: Spacing.horizontal,
    marginBottom: 16,
  },
  sectionTitle: {
    fontSize: 12,
    fontWeight: "600",
    textTransform: "uppercase",
    letterSpacing: 0.6,
    marginBottom: 8,
    paddingLeft: 4,
    opacity: 0.7,
  },
  groupedListGlass: {
    borderRadius: 14,
    overflow: "hidden",
  },
  groupedList: {
    paddingVertical: 2,
  },
  settingsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  settingsIconTile: {
    width: 30,
    height: 30,
    borderRadius: 8,
    justifyContent: "center",
    alignItems: "center",
  },
  settingsRowText: {
    flex: 1,
    fontSize: 15,
    fontWeight: "500",
  },
  rowDivider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: "rgba(255, 255, 255, 0.12)",
    marginLeft: 56,
  },
  deleteCard: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    paddingVertical: 14,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: "rgba(255, 59, 48, 0.4)",
    backgroundColor: "rgba(255, 59, 48, 0.08)",
  },
  deleteCardText: {
    color: "#FF3B30",
    fontSize: 15,
    fontWeight: "600",
    letterSpacing: 0.2,
  },
  // The one action that ends the conversation itself: the Vanish button's red.
  dangerCard: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    paddingVertical: 14,
    borderRadius: 14,
    backgroundColor: "rgba(255, 59, 48, 0.25)",
  },
  dangerCardText: {
    color: "#FF3B30",
    fontSize: 15,
    fontWeight: "600",
    letterSpacing: 0.2,
  },
});
