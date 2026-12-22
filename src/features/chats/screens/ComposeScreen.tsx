/**
 * Compose Screen
 * For sending first message to a new user (no existing conversation)
 *
 * Flow:
 * 1. User taps on new contact
 * 2. Navigate to /compose/{userId}
 * 3. Show compose UI with hint
 * 4. On send: create conversation + message atomically
 * 5. Navigate to actual /chat/{conversationId}
 */

import { setUpProfileFirst } from "@/presentation/prompts/setUpProfileFirst";
import React, { useCallback, useMemo, useState, useEffect } from "react";
import { View, Text, Platform, Pressable } from "react-native";
import { Spinner } from "@/ui/motion";
import { showAlert } from "@/shared/alert";
import { Stack, useLocalSearchParams } from "expo-router";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTheme } from "@/ui/theme";
import { useAuthUser } from "@/shared/hooks";
import { useConversationsContext } from "@/contexts/ConversationsContext";
import { useUsersContext } from "@/contexts/UsersContext";
import { ChatHeader } from "@/ui/ChatHeader/ChatHeader";
import { IconSymbol } from "@/ui/IconSymbol";
import { createStyles } from "./ComposeScreen.styles";
import { subscriptionService, type Tier } from "@/features/subscription";
import { UpgradeRequiredModal } from "@/features/subscription/components/UpgradeRequiredModal";
import { peerDisplayName, verifiedHandle } from "@/shared/formatters/userDisplay";
import { REQUEST_SHARES_IDENTITY_TEXT } from "@/shared/requestCopy";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import {
  DM_ALREADY_CONTACT,
  DM_REQUEST_TIER_GATE,
  DM_REQUEST_TIER_UNKNOWN,
  requestDm,
} from "@/core/use-cases/dm/requestDm";
import { logger } from "@/infrastructure/logger";
import { DomainError } from "@/core/use-cases/messages";
import {
  forgetFoundIntroDoor,
  foundIntroDoorOf,
  foundIntroTierOf,
} from "@/infrastructure/delivery/foundDoors";
import {
  contactTierUnknown,
  doorsNotReady,
  formatUserError,
  isDoorsNotReady,
} from "@/shared/errorMessages";
import { useAccountSuspension } from "@/presentation/hooks/useAccountSuspension";
import { SUSPENDED_REQUEST_COMPOSE_TEXT } from "@/features/reports/suspensionText";

/** The account was not found by a lookup in this session (or its door expired). */
const DM_REQUEST_NO_DOOR = "DM_REQUEST_NO_DOOR";

export default function ComposeScreen() {
  const { userId: targetUserId, via } = useLocalSearchParams<{ userId: string; via?: string }>();
  const router = useGuardedRouter();
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  // ChatInput pads itself by the bottom inset (insets.bottom + 12 on Android,
  // + 4 on iOS). The "Sending…" strip REPLACES it, and carried no inset at all —
  // so the moment the request went out the strip dropped under the home
  // indicator / nav bar and read as missing. Same rule as the composer it stands
  // in for; no keyboard branch, because the composer is gone by then.
  const sendingBottomPadding = insets.bottom + (Platform.OS === "android" ? 12 : 4);
  const { userId } = useAuthUser();
  // A request reaches someone new: the outbox holds it while the account is
  // suspended, and the screen says so before it is sent.
  const { suspension } = useAccountSuspension(userId);
  const styles = useMemo(() => createStyles(theme), [theme]);

  const [isSending, setIsSending] = useState(false);
  const [showTierUpgrade, setShowTierUpgrade] = useState(false);
  const [myTier, setMyTier] = useState<Tier>("FREE");
  const [targetUser, setTargetUser] = useState<{
    user_id: string;
    username: string;
    display_name?: string;
    profile_picture_url?: string;
    avatar_encryption_key?: string | null;
    bio?: string;
    handle_verified_for?: string | null;
  } | null>(null);

  const { findById: getUserById } = useUsersContext();
  const { findDirectConversation } = useConversationsContext();

  // Load target user info
  useEffect(() => {
    async function loadUser() {
      if (targetUserId) {
        const user = await getUserById(targetUserId);
        if (user && user.user_id) {
          setTargetUser(user as unknown as Parameters<typeof setTargetUser>[0]);
        }
      }
    }
    loadUser();
  }, [targetUserId, getUserById]);

  // Check if conversation already exists (in case user navigated here incorrectly)
  useEffect(() => {
    async function checkExisting() {
      if (userId && targetUserId) {
        const existing = await findDirectConversation(userId, targetUserId);
        if (existing?.conversation_id) {
          // Conversation exists, redirect to chat
          router.replace(`/chat/${existing.conversation_id}`);
        }
      }
    }
    checkExisting();
  }, [userId, targetUserId, findDirectConversation, router]);

  // Resolve current user's tier so the upgrade modal copy matches their state.
  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    subscriptionService
      .resolveTier(userId)
      .then(({ tier }) => {
        if (!cancelled) setMyTier(tier);
      })
      .catch(err => console.warn("[ComposeScreen] resolveTier failed:", err));
    return () => {
      cancelled = true;
    };
  }, [userId]);

  const handleBack = useCallback(() => {
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace("/(tabs)");
    }
  }, [router]);

  // Canonical schema stores the avatar encryption key on its own column
  // (the legacy `preferences.avatar_encryption_key` JSON blob was dropped —
  // see the maintainers' notes on legacy behaviours "Custom avatar key in preferences
  // JSON blob — DROPPED"). Reading from the legacy path here was producing
  // `hasEncryptionKey: false` and tripping IPFS image-decode errors on the
  // compose / pending-request screens.
  const avatarEncryptionKey = targetUser?.avatar_encryption_key ?? null;
  const hasCustomAvatar = !!avatarEncryptionKey;

  // A REQUEST CARRIES NO MESSAGE. Text flows only after consent.
  //
  // The first message used to ride along with the request, and that is an
  // unsolicited channel: anyone could put any text in front of anyone once. In
  // an app that sells privacy, that is surface for harassment that buys
  // nothing the recipient asked for. What they get now is WHO wants to talk;
  // what they say comes after "accept". The cost is context on the request
  // card, and it is the right cost.
  //
  // Kept separate from the backfill bug that used to make that first message
  // unreadable — that was fixed on its own (the backfill now opens what it
  // writes), so this is a product decision, not a workaround for a defect.
  const handleSendRequest = useCallback(async () => {
    if (!userId || !targetUserId || isSending) return;

    setIsSending(true);
    try {
      // No name: the person asked would read nobody. Asked first; nothing is sent.
      // MUTATION: not asked — a nameless account's request reaches them as nobody.
      if (!(await setUpProfileFirst(getLocalFirstInfra().db, userId, "message"))) return;
      // The request: deposited through the intro door the
      // private lookup found — the server never learns who asked whom. Without
      // a found door there is nothing to deposit through: the person looks the
      // account up again (the door may have expired).
      const door = foundIntroDoorOf(targetUserId);
      if (!door) throw new DomainError(DM_REQUEST_NO_DOOR);
      // The tier the same lookup stated: `requestDm` judges the contact rule on it — a profile or a link reaches this screen without the search row's refusal.
      await requestDm(
        {
          peerUserId: targetUserId,
          door: { via: "intro", door, peerTier: foundIntroTierOf(targetUserId) },
        },
        getLocalFirstInfra().relations.relation,
      );
      forgetFoundIntroDoor(targetUserId);

      // 4. Back to the Friends list: the request is
      //    sent, so the Add friend choice and the search under this screen are
      //    done too. dismissTo POPS to the Friends tab already alive in the
      //    stack, never router.replace("/(tabs)/friends"): replacing with a tabs
      //    route MOUNTS A SECOND FriendsScreen on top of the one already alive.
      //    Two FriendsScreen instances → two always-listening `friends:addFriend`
      //    subscribers + two UserSearchModal render sites → "Add Friend shows 2
      //    modals" / a modal instance that never unmounts (confirmed via
      //    instance-id logs: alive=2, leaked).
      router.dismissTo("/(tabs)/friends");
    } catch (error) {
      const code = (error as Error & { code?: string })?.code;
      if (isDoorsNotReady(error)) {
        showAlert("Try again", formatUserError(doorsNotReady));
      } else if (code === DM_REQUEST_TIER_GATE) {
        setShowTierUpgrade(true);
      } else if (code === DM_REQUEST_TIER_UNKNOWN) {
        showAlert("Try again", formatUserError(contactTierUnknown));
      } else if (code === DM_REQUEST_NO_DOOR) {
        showAlert("Search again", "Look this account up again to send the request.");
      } else if (code === DM_ALREADY_CONTACT) {
        // A friend already: looking them up is the way back when this phone holds no open
        // door of theirs (`reachNow`); with a door open nothing is done.
        // MUTATION: refused only — a friend gone silent can never be reached from here.
        const outcome = await getLocalFirstInfra()
          .relations.reconnect(targetUserId)
          .catch(() => "lookup-failed" as const);
        logger.info("compose.reconnect", { outcome });
        if (outcome === "reached" || outcome === "handed-over" || outcome === "already-asked") {
          showAlert("Reconnecting", `Reconnecting with ${peerDisplayName(targetUser)}.`);
        } else {
          showAlert("Already friends", "You're already friends.");
        }
      } else {
        console.error("[ComposeScreen] Error sending request:", error);
        showAlert("Error", "Failed to send request. Please try again.");
      }
    } finally {
      setIsSending(false);
    }
  }, [userId, targetUserId, targetUser, isSending, router]);

  // Loading state
  if (!targetUser) {
    return (
      <>
        <Stack.Screen options={{ headerShown: false }} />
        <View style={styles.container}>
          <View style={styles.loadingContainer}>
            <Spinner size={36} tone="brand" />
          </View>
        </View>
      </>
    );
  }

  const displayName = peerDisplayName(targetUser);
  // What the searcher already knows about this stranger and nothing more:
  // a name they typed is the handle (the server found the account by its tag);
  // a pair code says nothing about the name, and the screen says how they were
  // found. The display name and the avatar wait for the acceptance.
  const subtitle =
    verifiedHandle(targetUser) ?? (via === "code" ? "Found by pair code" : "New conversation");

  return (
    <>
      <Stack.Screen options={{ headerShown: false }} />
      <View style={styles.container}>
        {/* Header */}
        <ChatHeader
          title={displayName}
          subtitle={subtitle}
          avatarUrl={targetUser.profile_picture_url}
          userId={targetUser.user_id}
          encryptionKey={hasCustomAvatar ? avatarEncryptionKey : undefined}
          isUserAvatar={hasCustomAvatar}
          onBackPress={handleBack}
        />

        {/* No composer: a request is identity, not text. */}
        <View style={styles.contentContainer}>
          <View style={styles.emptyContainer}>
            <IconSymbol name="envelope.badge" size={64} color={theme.colors.textSecondary} />
            <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>Send a request</Text>
            <Text style={[styles.emptySubtext, { color: theme.colors.textSecondary }]}>
              {REQUEST_SHARES_IDENTITY_TEXT}
            </Text>
            {suspension && (
              <Text
                style={[styles.emptySubtext, { color: theme.colors.warning }]}
                testID="compose-request-suspended"
              >
                {SUSPENDED_REQUEST_COMPOSE_TEXT}
              </Text>
            )}
          </View>

          {isSending ? (
            <View style={[styles.sendingContainer, { paddingBottom: sendingBottomPadding }]}>
              <Spinner size={20} tone="brand" />
              <Text style={[styles.sendingText, { color: theme.colors.textSecondary }]}>
                Sending…
              </Text>
            </View>
          ) : (
            <View style={[styles.requestButtonWrap, { paddingBottom: sendingBottomPadding }]}>
              <Pressable
                onPress={handleSendRequest}
                accessibilityRole="button"
                style={({ pressed }) => [
                  styles.requestButton,
                  pressed && styles.requestButtonPressed,
                ]}
              >
                <Text style={styles.requestButtonText}>Send request</Text>
              </Pressable>
            </View>
          )}
        </View>
      </View>
      <UpgradeRequiredModal
        visible={showTierUpgrade}
        reason="message-tier"
        currentTier={myTier}
        onClose={() => {
          setShowTierUpgrade(false);
          router.back();
        }}
      />
    </>
  );
}
