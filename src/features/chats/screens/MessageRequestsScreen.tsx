/**
 * MessageRequestsScreen
 * Every request the user has, in one place: the ones waiting for
 * their answer (direct requests, group invitations, join requests: accept,
 * decline, block) and the ones they sent: message requests (cancel) and join
 * requests to public groups (withdraw). Opened from the compact
 * "Requests" row, the plus menu and a request push.
 */

import React, { useMemo, useCallback, useEffect, useRef } from "react";
import { View, Text, ScrollView, Platform } from "react-native";
import * as Notifications from "expo-notifications";
import { dismissNtfyTypeNotifications } from "anchat-ntfy";
import { PullToRefresh } from "@/ui/PullToRefresh";
import { Spinner } from "@/ui/motion";
import { showAlert } from "@/shared/alert";
import {
  doorsNotReady,
  formatUserError,
  humanizeError,
  humanizePrivateGroupError,
  isDoorsNotReady,
} from "@/shared/errorMessages";
import { Stack, useFocusEffect } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { peerDisplayName, requesterDisplayName } from "@/shared/formatters/userDisplay";
import { useMessageRequestsContext } from "@/contexts/MessageRequestsContext";
import { useTheme } from "@/ui/theme";
import { InnerGlassHeader, IconSymbol } from "@/ui";
import { useAuthUser } from "@/shared/hooks";
import { MessageRequestCard } from "../components/MessageRequestCard/MessageRequestCard";
import { SentRequestCard } from "../components/SentRequestCard/SentRequestCard";
import { createStyles } from "./MessageRequestsScreen.styles";
import { logger } from "@/infrastructure/logger";
import { dismissRequestNotices } from "@/services/requestNotices";
import { subscriptionService, useTierRefreshTick, type Tier } from "@/features/subscription";
import { requestsSeenIsCurrent } from "../requestsEntry";
import { avatarInfoOf } from "@/shared/avatarContext";
import { BanFromGroupDialog } from "@/features/profile/components/BanFromGroupDialog";
import {
  requesterCardRowOf,
  useRequesterCardsExpected,
} from "@/presentation/hooks/useRequesterCardsExpected";
import { useBareProfilesAsked } from "@/presentation/hooks/useBareProfilesAsked";

// Clears the absolute InnerGlassHeader (top:0) so the first card doesn't render
// under it. paddingTop = insets.top + this; mirrors the seed screens.
const HEADER_CLEARANCE = 72;

/**
 * The name the Sent list draws for who was asked: their display name once the
 * request is answered, before that the username the searcher typed, when a
 * lookup verified it — else "User".
 */
function sentRecipientName(request: {
  recipient_display_name?: string;
  recipient_username?: string;
  recipient_handle_verified_for?: string;
}): string {
  // No `profile_state` on purpose: the asker's own lookup stub is not a profile the
  // request is waiting for, and the Sent row says "User" until the answer.
  return peerDisplayName({
    display_name: request.recipient_display_name,
    username: request.recipient_username,
    handle_verified_for: request.recipient_handle_verified_for,
  });
}

export default function MessageRequestsScreen() {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useGuardedRouter();
  const { userId } = useAuthUser();
  const styles = useMemo(() => createStyles(theme), [theme]);

  // OPTIMIZATION: Use shared context instead of creating new hook instance
  const {
    pendingDirectRequests,
    pendingGroupRequests,
    pendingSentRequests,
    sentJoinRequests,
    incomingJoinRequests,
    receivedKeys,
    seenKeys,
    resolved,
    markReceivedSeen,
    loading,
    acceptDirectRequest,
    declineDirectRequest,
    blockDirectRequest,
    acceptGroupRequest,
    declineGroupRequest,
    blockGroupRequest,
    approveJoinRequest,
    rejectJoinRequest,
    banJoinRequestUser,
    cancelSentRequest,
    withdrawJoinRequest,
    refresh,
  } = useMessageRequestsContext();

  const [refreshing, setRefreshing] = React.useState(false);

  // Resolve the tier of each request sender (DIRECT) / requester (JOIN) so the
  // card renders a tier badge next to their name — same as Add-Friend / Blocked
  // Users. One batched `user.tiers` call covers all senders. GROUP invitations show a group name,
  // not a user, so they're excluded.
  const [userTiers, setUserTiers] = React.useState<Map<string, Tier>>(new Map());
  // The server announces a change of a sender's tier.
  const tierRefresh = useTierRefreshTick([
    ...pendingDirectRequests.map(r => r.sender_id),
    ...incomingJoinRequests.map(r => r.requester_user_id),
  ]);
  useEffect(() => {
    // Only the ids: the tier of another account is the server's word (`user.tiers`),
    // not a field of a profile row.
    const users = [
      ...pendingDirectRequests.map(r => ({ user_id: r.sender_id })),
      ...incomingJoinRequests.map(r => ({ user_id: r.requester_user_id })),
    ].filter(u => !!u.user_id);
    if (users.length === 0) {
      setUserTiers(new Map());
      return;
    }
    let cancelled = false;
    subscriptionService
      .resolveTiersForUsers(users)
      .then(tierMap => {
        if (!cancelled) setUserTiers(tierMap);
      })
      .catch(err => logger.warn("[MessageRequests] resolveTiersForUsers failed", { err }));
    return () => {
      cancelled = true;
    };
  }, [pendingDirectRequests, incomingJoinRequests, tierRefresh]);

  // A join request whose requester's card is still on its way says it is loading, not "User".
  const joinCardsExpected = useRequesterCardsExpected(
    userId,
    incomingJoinRequests.map(requesterCardRowOf),
  );
  // A requester read before their profile landed is asked for again while the page is shown.
  useBareProfilesAsked(incomingJoinRequests.map(r => r.requester_user_id));

  // Opening the page is seeing the received requests: the seen set
  // becomes exactly what is listed, so the plus button's badge clears and the
  // Chats row stays away until a request arrives that is not in it. It is kept
  // current while the page is open (a request arriving under the user's eyes is
  // seen; an answered one's key is dropped, so a later invitation to the same
  // group is new). Only once the lists have actually been read: before that
  // they are empty, and recording "nothing" would turn every waiting request
  // unseen again.
  useEffect(() => {
    if (!resolved || requestsSeenIsCurrent(receivedKeys, seenKeys)) return;
    markReceivedSeen().catch(err =>
      logger.error("[MessageRequests] recording the requests as seen failed", { err }),
    );
  }, [resolved, receivedKeys, seenKeys, markReceivedSeen]);

  // The page in front is the requests seen, so their notifications leave the tray (and the
  // Android launcher badge with them): their tap opens this page, not a chat, so opening a chat
  // never took them down. Again when the listed requests change while the page is in front, as
  // a request that arrives under the user's eyes is seen too. A refusal is said by name; the
  // page works all the same.
  const receivedSignature = receivedKeys.join("\n");
  useFocusEffect(
    useCallback(() => {
      dismissRequestNotices({
        platform: Platform.OS,
        dismissAndroid: dismissNtfyTypeNotifications,
        delivered: () => Notifications.getPresentedNotificationsAsync(),
        dismissIos: id => Notifications.dismissNotificationAsync(id),
      }).catch(err => {
        logger.warn("notify.request_notices_dismiss_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
      // eslint-disable-next-line react-hooks/exhaustive-deps -- re-run when the listed requests change
    }, [receivedSignature]),
  );

  // Track if we had requests before (to know when list becomes empty)
  const hadRequestsRef = useRef(false);
  const totalRequests =
    pendingDirectRequests.length +
    pendingGroupRequests.length +
    incomingJoinRequests.length +
    pendingSentRequests.length +
    sentJoinRequests.length;

  // Update ref when we have requests
  useEffect(() => {
    if (totalRequests > 0) {
      hadRequestsRef.current = true;
    }
  }, [totalRequests]);

  // Navigate back when list becomes empty (after having requests)
  useEffect(() => {
    if (hadRequestsRef.current && totalRequests === 0 && !loading) {
      console.log("[MessageRequestsScreen] List empty, navigating back");
      router.back();
    }
  }, [totalRequests, loading, router]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await refresh();
    } finally {
      setRefreshing(false);
    }
  }, [refresh]);

  // DIRECT message handlers
  const handleAcceptDirect = useCallback(
    async (conversationId: string) => {
      try {
        await acceptDirectRequest(conversationId);
        // Replace current screen with conversation so back goes to Chats
        router.replace(`/chat/${conversationId}` as any);
      } catch (error) {
        if (isDoorsNotReady(error)) showAlert("Try again", formatUserError(doorsNotReady));
        else showAlert("Error", "Failed to accept message request");
      }
    },
    [acceptDirectRequest, router],
  );

  const handleDeclineDirect = useCallback(
    async (conversationId: string, senderId: string) => {
      try {
        await declineDirectRequest(conversationId, senderId);
      } catch (error) {
        showAlert("Error", "Failed to decline message request");
      }
    },
    [declineDirectRequest],
  );

  const handleBlockDirect = useCallback(
    async (conversationId: string, senderId: string) => {
      showAlert(
        "Block User",
        "This will block the user and delete the conversation. Are you sure?",
        [
          { text: "Cancel", style: "cancel" },
          {
            text: "Block",
            style: "destructive",
            onPress: async () => {
              try {
                await blockDirectRequest(conversationId, senderId);
              } catch (error) {
                showAlert("Error", "Failed to block user");
              }
            },
          },
        ],
      );
    },
    [blockDirectRequest],
  );

  // GROUP invitation handlers
  // One accept per invitation at a time: the accept mints doors over the network first, and a
  // second tap meanwhile ran a second accept.
  const acceptingGroups = useRef(new Set<string>());
  const handleAcceptGroup = useCallback(
    async (conversationId: string) => {
      if (acceptingGroups.current.has(conversationId)) return;
      acceptingGroups.current.add(conversationId);
      try {
        await acceptGroupRequest(conversationId);
        // Replace current screen with group so back goes to Chats
        router.replace(`/chat/${conversationId}` as any);
      } catch (error) {
        // Named in the log: the alert alone leaves nothing to read.
        logger.error(
          "requests.group_accept_failed",
          error instanceof Error ? error : new Error(String(error)),
        );
        showAlert(
          "Error",
          formatUserError(
            humanizePrivateGroupError(error, {
              message: "Couldn't accept the group invitation. Try again.",
              code: "GRP-038",
            }),
          ),
        );
      } finally {
        acceptingGroups.current.delete(conversationId);
      }
    },
    [acceptGroupRequest, router],
  );

  const handleDeclineGroup = useCallback(
    async (conversationId: string) => {
      try {
        await declineGroupRequest(conversationId);
      } catch (error) {
        showAlert("Error", "Failed to decline invitation");
      }
    },
    [declineGroupRequest],
  );

  const handleBlockGroup = useCallback(
    async (conversationId: string) => {
      showAlert(
        "Block Group",
        "This will block the group. You won't be able to be added again. Are you sure?",
        [
          { text: "Cancel", style: "cancel" },
          {
            text: "Block",
            style: "destructive",
            onPress: async () => {
              try {
                await blockGroupRequest(conversationId);
              } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                logger.error("[handleBlockGroup] block failed", {
                  conversationId,
                  error: message,
                  stack: error instanceof Error ? error.stack : undefined,
                });
                // A private group's owner is refused by name (GROUP_OWNER_CANNOT_LEAVE).
                showAlert(
                  "Block failed",
                  formatUserError(
                    humanizePrivateGroupError(error, {
                      message: "Couldn't block. Try again.",
                      code: "GRP-006",
                    }),
                  ),
                );
              }
            },
          },
        ],
      );
    },
    [blockGroupRequest],
  );

  // JOIN request handlers (someone wants to join a group I own/admin)
  const handleApproveJoin = useCallback(
    async (conversationId: string, requesterUserId: string) => {
      try {
        await approveJoinRequest(conversationId, requesterUserId);
      } catch (error) {
        showAlert("Error", "Failed to approve join request");
      }
    },
    [approveJoinRequest],
  );

  const handleRejectJoin = useCallback(
    async (conversationId: string, requesterUserId: string) => {
      try {
        await rejectJoinRequest(conversationId, requesterUserId);
      } catch (error) {
        showAlert("Error", "Failed to reject join request");
      }
    },
    [rejectJoinRequest],
  );

  // Ban: asked first in BanFromGroupDialog, which names the person and
  // offers the personal block as a separate choice.
  const [banTarget, setBanTarget] = React.useState<{
    conversationId: string;
    userId: string;
    name: string;
  } | null>(null);
  const handleBanJoin = useCallback(
    async (userId: string, alsoBlock: boolean) => {
      const target = banTarget;
      setBanTarget(null);
      if (!target) return;
      try {
        await banJoinRequestUser(target.conversationId, userId, alsoBlock);
      } catch (error) {
        logger.error("[handleBanJoin] ban failed", error);
        showAlert(
          "Couldn't ban",
          formatUserError(
            humanizeError(error, {
              message: "Couldn't ban this person. Try again.",
              code: "GRP-027",
            }),
          ),
        );
      }
    },
    [banJoinRequestUser, banTarget],
  );

  // Cancel a request I sent (the old Sent Requests screen's action, kept here).
  const handleCancelSent = useCallback(
    (conversationId: string, recipientName: string) => {
      showAlert("Cancel Request", `Cancel your message request to ${recipientName}?`, [
        { text: "No", style: "cancel" },
        {
          text: "Yes, Cancel",
          style: "destructive",
          onPress: async () => {
            try {
              await cancelSentRequest(conversationId);
            } catch (error) {
              showAlert("Error", "Failed to cancel request");
            }
          },
        },
      ]);
    },
    [cancelSentRequest],
  );

  // Withdraw a join request I made to a public group (the public groups list's
  // cancel), asked first.
  const handleWithdrawJoin = useCallback(
    (conversationId: string, groupName: string) => {
      showAlert("Cancel Request", `Cancel your request to join ${groupName}?`, [
        { text: "No", style: "cancel" },
        {
          text: "Yes, Cancel",
          style: "destructive",
          onPress: async () => {
            try {
              await withdrawJoinRequest(conversationId);
            } catch (error) {
              logger.error(
                "requests.join_withdraw_failed",
                error instanceof Error ? error : new Error(String(error)),
              );
              showAlert(
                "Error",
                formatUserError(
                  humanizeError(error, {
                    message: "Couldn't withdraw. Try again.",
                    code: "GRP-005",
                  }),
                ),
              );
            }
          },
        },
      ]);
    },
    [withdrawJoinRequest],
  );

  const hasRequests = totalRequests > 0;

  const handleBack = useCallback(() => {
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace("/(tabs)");
    }
  }, [router]);

  if (loading && !refreshing) {
    return (
      <>
        <Stack.Screen options={{ headerShown: false }} />
        <View style={styles.container}>
          <InnerGlassHeader title="Requests" onBackPress={handleBack} />
          <View style={styles.loadingContainer}>
            <Spinner size={36} tone="brand" />
          </View>
        </View>
      </>
    );
  }

  return (
    <>
      <Stack.Screen options={{ headerShown: false }} />
      <View style={styles.container}>
        <InnerGlassHeader title="Requests" onBackPress={handleBack} />

        <PullToRefresh
          refreshing={refreshing}
          onRefresh={handleRefresh}
          offsetTop={insets.top + HEADER_CLEARANCE}
        >
          <ScrollView
            style={styles.content}
            contentContainerStyle={[
              styles.scrollContent,
              { paddingTop: insets.top + HEADER_CLEARANCE },
            ]}
          >
            {!hasRequests ? (
              <View style={styles.emptyContainer}>
                <IconSymbol
                  name="message"
                  size={64}
                  color={theme.colors.textSecondary}
                  style={styles.emptyIcon}
                />
                <Text style={styles.emptyTitle}>No Requests</Text>
                <Text style={styles.emptySubtitle}>
                  When someone new messages you or invites you to a group, it will appear here, and
                  so will the requests you send until they are answered.
                </Text>
              </View>
            ) : (
              <>
                {/* Direct Message Requests */}
                {pendingDirectRequests.length > 0 && (
                  <View style={styles.sectionContainer}>
                    <Text style={styles.sectionTitle}>Messages</Text>
                    {pendingDirectRequests.map(request => {
                      // The canonical column is the only place the key lives.
                      const senderAvatar = avatarInfoOf(
                        request.sender_avatar_url,
                        (request as { sender_avatar_encryption_key?: string | null })
                          .sender_avatar_encryption_key,
                      );
                      const avatarEncryptionKey = senderAvatar.encryptionKey;
                      const isUserAvatar = senderAvatar.isCustom;

                      return (
                        <MessageRequestCard
                          key={request.conversation_id}
                          type="DIRECT"
                          conversationId={request.conversation_id}
                          title={requesterDisplayName({
                            display_name: request.sender_display_name,
                            username: request.sender_username,
                            handle_verified_for: request.sender_handle_verified_for,
                            profile_state: request.sender_profile_state,
                          })}
                          subtitle="wants to send you a message"
                          avatarUrl={request.sender_avatar_url}
                          senderId={request.sender_id}
                          avatarEncryptionKey={avatarEncryptionKey}
                          isUserAvatar={isUserAvatar}
                          bio={request.sender_bio}
                          messagePreview={
                            request.last_message?.decrypted_content ||
                            request.last_message?.encrypted_content
                          }
                          onAccept={() => handleAcceptDirect(request.conversation_id)}
                          onDecline={() =>
                            handleDeclineDirect(request.conversation_id, request.sender_id)
                          }
                          onBlock={() =>
                            handleBlockDirect(request.conversation_id, request.sender_id)
                          }
                          tier={userTiers.get(request.sender_id)}
                        />
                      );
                    })}
                  </View>
                )}

                {/* Group Invitations */}
                {pendingGroupRequests.length > 0 && (
                  <View style={styles.sectionContainer}>
                    <Text style={styles.sectionTitle}>Group Invitations</Text>
                    {pendingGroupRequests.map(request => (
                      <MessageRequestCard
                        key={request.conversation_id}
                        type="GROUP"
                        conversationId={request.conversation_id}
                        title={request.group_name || "Group"}
                        subtitle={`Invited by ${requesterDisplayName({
                          display_name: request.requested_by_display_name,
                          username: request.requested_by_username,
                          handle_verified_for: request.requested_by_handle_verified_for,
                          profile_state: request.requested_by_profile_state,
                        })}`}
                        avatarUrl={request.group_avatar_url}
                        description={request.group_description}
                        memberCount={request.member_count}
                        onAccept={() => handleAcceptGroup(request.conversation_id)}
                        onDecline={() => handleDeclineGroup(request.conversation_id)}
                        onBlock={() => handleBlockGroup(request.conversation_id)}
                      />
                    ))}
                  </View>
                )}

                {/* Join Requests — users wanting to join a public group I own/admin */}
                {incomingJoinRequests.length > 0 && (
                  <View style={styles.sectionContainer}>
                    <Text style={styles.sectionTitle}>Join Requests</Text>
                    {incomingJoinRequests.map(request => {
                      // Resolve the requester's encrypted avatar (same as the
                      // DIRECT card): user avatars are encrypted IPFS, so the
                      // encryption key is required or the avatar can't render.
                      const requesterAvatar = avatarInfoOf(
                        request.requester_avatar_url,
                        request.requester_avatar_encryption_key,
                      );
                      const avatarEncryptionKey = requesterAvatar.encryptionKey;
                      const isUserAvatar = requesterAvatar.isCustom;
                      const requesterName = requesterDisplayName({
                        display_name: request.requester_display_name,
                        username: request.requester_username,
                        handle_verified_for: request.requester_handle_verified_for,
                        profile_state: request.requester_profile_state,
                      });
                      const cardExpected = joinCardsExpected.has(requesterCardRowOf(request).key);
                      return (
                        <MessageRequestCard
                          key={`join-${request.conversation_id}-${request.requester_user_id}`}
                          type="JOIN"
                          conversationId={request.conversation_id}
                          title={requesterName}
                          titleLoading={cardExpected}
                          subtitle={`wants to join ${request.group_name}`}
                          avatarUrl={request.requester_avatar_url}
                          avatarEncryptionKey={avatarEncryptionKey}
                          isUserAvatar={isUserAvatar}
                          senderId={request.requester_user_id}
                          onAccept={() =>
                            handleApproveJoin(request.conversation_id, request.requester_user_id)
                          }
                          onDecline={() =>
                            handleRejectJoin(request.conversation_id, request.requester_user_id)
                          }
                          onBan={() =>
                            setBanTarget({
                              conversationId: request.conversation_id,
                              userId: request.requester_user_id,
                              name: requesterName,
                            })
                          }
                          tier={userTiers.get(request.requester_user_id)}
                        />
                      );
                    })}
                  </View>
                )}

                {/* Sent — message and join requests I made that nobody has answered yet */}
                {(pendingSentRequests.length > 0 || sentJoinRequests.length > 0) && (
                  <View style={styles.sectionContainer}>
                    <Text style={styles.sectionTitle}>Sent</Text>
                    {pendingSentRequests.map(request => (
                      <SentRequestCard
                        key={request.conversation_id}
                        conversationId={request.conversation_id}
                        recipientName={sentRecipientName(request)}
                        avatarUrl={request.recipient_avatar_url}
                        recipientAvatarEncryptionKey={request.recipient_avatar_encryption_key}
                        recipientId={request.recipient_id}
                        messagePreview={
                          request.last_message?.decrypted_content ||
                          request.last_message?.encrypted_content
                        }
                        onCancel={() =>
                          handleCancelSent(request.conversation_id, sentRecipientName(request))
                        }
                        sendHold={request.send_hold}
                      />
                    ))}
                    {sentJoinRequests.map(request => {
                      const groupName = request.group_name || "Group";
                      return (
                        <SentRequestCard
                          key={`join-${request.conversation_id}`}
                          conversationId={request.conversation_id}
                          recipientName={groupName}
                          avatarUrl={request.group_avatar_url}
                          isGroup
                          onCancel={() => handleWithdrawJoin(request.conversation_id, groupName)}
                        />
                      );
                    })}
                  </View>
                )}
              </>
            )}
          </ScrollView>
        </PullToRefresh>
        <BanFromGroupDialog
          target={banTarget && { userId: banTarget.userId, name: banTarget.name, isMember: false }}
          onCancel={() => setBanTarget(null)}
          onConfirm={handleBanJoin}
          theme={theme}
        />
      </View>
    </>
  );
}
