/**
 * Group Profile Screen
 * Displays group information and allows editing name, avatar, and managing members
 */

import { ChatProtectionSheet } from "@/features/chats/components/ChatProtectionSheet";
import { reportHref } from "@/features/reports/reportRoute";
import { freshReader } from "@/infrastructure/sync/deviceOnlyConversation";
import { isPrivateGroupIn } from "@/core/use-cases/groups/privateGroup";
import type { User } from "@/db/types";
import { UserSearchModal } from "@/features/friends/components/UserSearchModal";
import { useConversation, useGroupMembers, useGroupHiddenMembers } from "@/presentation/hooks";
import { useGroupExitFlow } from "@/features/groups/hooks/useGroupExitFlow";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { useFriends } from "@/presentation/hooks/useFriends";
import { useBlockedUsersContext } from "@/contexts/BlockedUsersContext";
import { createGroupCandidates } from "@/shared/createGroupCandidates";
import { getAttachmentManager } from "@/data/attachments/AttachmentManager";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { useConversationMute, MUTE_DURATIONS } from "@/presentation/hooks/useConversationMute";
import {
  joinPresetToTiers,
  joinTiersToPreset,
  canSetJoinPreset,
  JOIN_PRESET_HELP,
  useGroupManagementGate,
  useSubscription,
  subscriptionService,
  type JoinPreset,
} from "@/features/subscription";
import { useGroupScreenshotBlock } from "@/features/screenshotBlock";
import { ChatBackgroundRow } from "@/features/chats/backgrounds/ChatBackgroundRow";
import {
  UpgradeRequiredModal,
  type UpgradeReason,
} from "@/features/subscription/components/UpgradeRequiredModal";
import { useTheme } from "@/ui/theme";
import { IconSymbol, UserAvatar, useRoomManagement, AvatarViewer, InnerGlassHeader } from "@/ui";
import { headerTopInset } from "@/ui/headerTopInset";
import { PrivacyShield } from "@/features/touchReveal";
import { AnimatedStarsBackground } from "@/ui/AnimatedStarsBackground/AnimatedStarsBackground";
import { useGroupRooms } from "@/features/chats/hooks/useGroupRooms";
import { setPendingRoomSelection } from "@/state/stores/pendingRoomSelection";
import { useCall } from "@/calling";
import { useLiveSpace } from "@/presentation/hooks/useSpaces";
import { useAuthUser } from "@/shared/hooks";
import Animated from "react-native-reanimated";
import { Pressable as MotionPressable, Spinner, useDelayedFlag } from "@/ui/motion";
import {
  ProfileTitlePanel,
  TITLE_AVATAR_SIZE,
  titleAvatarRange,
  useProfileScroll,
} from "@/ui/ProfileIdentityCard";
import {
  HERO_AVATAR_EXTENT,
  HERO_AVATAR_OVERLAP,
  HERO_ROUNDED_RADIUS,
  ProfileCoverActions,
  ProfileCoverHero,
} from "@/ui/ProfileCover";
import { useSafeImagePicker } from "@/shared/hooks/useSafeImagePicker";
import { downscaleAvatar } from "@/shared/avatar/downscaleAvatar";
import { Stack, useLocalSearchParams, useFocusEffect } from "expo-router";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { ADD_MEMBERS_PARAM } from "@/features/chats/services/createInvitationsNotice";
import { exitToTabs } from "@/shared/navigation/exitToTabs";
import * as React from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  Switch,
  Text,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from "react-native";
import { PrivateTextInput } from "@/ui/PrivateTextInput";
import { TIER_COLORS } from "@/features/subscription";
import { showAlert } from "@/shared/alert";
import {
  humanizeError,
  formatUserError,
  callsNotUpYetError,
  groupFull,
  groupAtMaxMembers,
  groupAddInviteeBanned,
  slugCheckFailureNote,
} from "@/shared/errorMessages";
import { GroupRuleError } from "@/data/crypto/v2/groupRules";
import {
  FREE_GROUP_MEMBER_LIMIT,
  PRIVATE_GROUP_MAX_MEMBERS,
} from "@/features/subscription/constants";
import { GroupMaxMembersError, TIER_GATE_MEMBER_CAP } from "@/core/use-cases/groups/memberCap";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { styles } from "./GroupProfileScreen.styles";
import {
  BanFromGroupDialog,
  BannedMembersSection,
  IncomingJoinRequestsSection,
  MemberManagementModal,
  MembersSection,
  AllMembersPage,
  TransferOwnershipModal,
  PendingInvitationsSection,
} from "../components";
import { GroupMembershipPill, GroupSafetySection } from "../components/GroupSafetySection";
import { FriendSharedTabs, type SharedExtraTab } from "../components/FriendSharedTabs";
import { GroupLiveBadge } from "../components/GroupLiveBadge";
import { useGroupState } from "@/presentation/hooks/useGroupState";
import { useMessageRequests } from "@/presentation/hooks/useMessageRequests";
import { useGroupBans } from "@/presentation/hooks/useGroupBans";
import { canBanMember } from "@/core/use-cases/groups/groupBans";
import { canChangeMemberRoles, canRemoveMember, groupOwnerId } from "@/domain/group/owner";
import * as Clipboard from "expo-clipboard";
import { knownPeerName, peerDisplayName } from "@/shared/formatters/userDisplay";
import { logger } from "@/infrastructure/logger";
import { Toast, useToast } from "@/ui/Toast";
import { unbanToastText } from "../unbanToast";
import { ENV } from "@/config/env";

/** The corner of a group's avatar (`UserAvatar` variant "rounded"): the hero and the bar clip to it. */
const GROUP_AVATAR_RADIUS = HERO_ROUNDED_RADIUS;

/** The red of a live call, as the chat header's ring and the LIVE badge draw it. */
const LIVE_RING_RED = "#FF3B30";

export default function GroupProfileScreen() {
  // Suppress the biometric auto-lock while the picker backgrounds the app.
  const { launchImageLibraryAsync } = useSafeImagePicker();
  const { id, [ADD_MEMBERS_PARAM]: addMembersParam } = useLocalSearchParams<{
    id: string;
    [ADD_MEMBERS_PARAM]?: string;
  }>();
  const router = useGuardedRouter();
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const { userId } = useAuthUser();
  const conversationId = id as string;

  const [isEditingName, setIsEditingName] = useState(false);
  const [editedName, setEditedName] = useState("");
  const [isEditingDescription, setIsEditingDescription] = useState(false);
  const [editedDescription, setEditedDescription] = useState("");
  /** Edit-handle state for public groups. Slug change cascades to the share URL. */
  const [editedSlug, setEditedSlug] = useState("");
  const [slugCheckState, setSlugCheckState] = useState<
    "idle" | "checking" | "available" | "taken" | "invalid" | "failed"
  >("idle");
  const [slugError, setSlugError] = useState<string | null>(null);
  const [isSavingSlug, setIsSavingSlug] = useState(false);
  /**
   * Optimistic UI state for the VIP-only toggle. Holds the user's intended
   * value while the rqlite write replicates. Cleared once the server-side
   * conversation row reflects the same value (handled via the effect below).
   */
  const [optimisticJoinTiers, setOptimisticJoinTiers] = useState<string | null>(null);
  /** Same optimistic pattern for the screenshot-protection toggle. */
  const [optimisticScreenshotProtection, setOptimisticScreenshotProtection] = useState<
    boolean | null
  >(null);
  // Group-level screenshot protection (admin-managed, replicated to all members).
  const groupScreenshotProtection = useGroupScreenshotBlock(conversationId);
  /** Same optimistic pattern for the hide-member-list toggle. */
  const [optimisticHiddenMembers, setOptimisticHiddenMembers] = useState<boolean | null>(null);
  // Group-level "hide member list" (admin-managed, replicated to all members).
  const groupHiddenMembers = useGroupHiddenMembers(conversationId);
  /** Drawer that consolidates every editable field (name/desc/handle/avatar/
   *  vip-only toggle) behind a single CTA. Replaces inline pencil overlays. */
  const [isEditDrawerOpen, setIsEditDrawerOpen] = useState(false);
  const [isUpdatingAvatar, setIsUpdatingAvatar] = useState(false);
  const [userSearchVisible, setUserSearchVisible] = useState(false);
  const [showAvatarViewer, setShowAvatarViewer] = useState(false);
  const [avatarPreviewUri, setAvatarPreviewUri] = useState<string | null>(null);
  const [isLoadingPreview, setIsLoadingPreview] = useState(false);
  const [cancellingUserId, setCancellingUserId] = useState<string | null>(null);
  const [usersWhoBlockedGroup, setUsersWhoBlockedGroup] = useState<string[]>([]);
  const [managingMember, setManagingMember] = useState<User | null>(null);
  // "See all N" on the Members tab: the full-screen list of every member.
  const [allMembersOpen, setAllMembersOpen] = useState(false);
  const [isManageMemberLoading, setIsManageMemberLoading] = useState(false);
  // The page's scroll, read by the cover hero and the bar's title panel.
  // The cover from the top of the screen, as the friend profile's: the back button sits on
  // it, and the title panel comes in while the hero's avatar passes under the bar (the back
  // button's row: headerTopInset, a 44-point button, 8 under it).
  const coverHeight = insets.top + 150;
  const barBottom = headerTopInset(insets.top) + 52;
  const titleAvatarScroll = titleAvatarRange(
    coverHeight - HERO_AVATAR_OVERLAP,
    HERO_AVATAR_EXTENT,
    barBottom,
  );
  // A scroll stopping inside that range settles at its nearer end, and the page is tall enough
  // to finish it: only the avatar goes up, the name and lines under it stay.
  const scroll = useProfileScroll(titleAvatarScroll);
  const { height: viewportHeight } = useWindowDimensions();
  // The one confirmation toast (the unban's).
  const { toast, showToast } = useToast();

  // The group's live Space, from the local DB (the server's rows).
  const live = useLiveSpace(conversationId);
  const liveSpace = live.space;
  const hasActiveCall = !!liveSpace;

  const isDark = true;

  // Load conversation data
  const {
    conversation,
    participants,
    pendingUsers,
    loading,
    updateConversation,
    cancelInvitation,
    refresh,
  } = useConversation({
    conversationId,
    userId: userId || "",
  });

  // The loading spinner, only once the read has taken 300 ms.
  const loadingSpinnerShown = useDelayedFlag(loading);

  // Mute functionality
  const { isMuted, mute, unmute, toggleMute } = useConversationMute({
    conversationId,
    userId: userId || "",
  });

  // Load avatar preview when viewer is opened
  React.useEffect(() => {
    if (!showAvatarViewer || !conversation?.avatar_url) {
      setAvatarPreviewUri(null);
      return;
    }

    let cancelled = false;
    const loadPreview = async () => {
      // Create a local reference to satisfy TypeScript and ensure it doesn't change
      const currentAvatarUrl = conversation?.avatar_url;
      const currentSettings = conversation?.settings;

      if (!currentAvatarUrl || !userId) return;

      try {
        setIsLoadingPreview(true);

        // 1. Check if it's already a full URI (fallback)
        if (currentAvatarUrl.startsWith("http") || currentAvatarUrl.startsWith("file")) {
          setAvatarPreviewUri(currentAvatarUrl);
          return;
        }

        // 2. Try cache first (UserAvatar caches by raw avatar_url for plaintext images)
        const { getCachedAvatarUri, cacheAvatarFromDataUri } = require("@/shared/avatarCache");
        const cachedUri = await getCachedAvatarUri(currentAvatarUrl);

        if (cachedUri && !cancelled) {
          setAvatarPreviewUri(cachedUri);
          return;
        }

        // 3. Group avatars are now plaintext IPFS bytes — fetch directly via
        //    the same proxy helper that UserAvatar uses, no decryption needed.
        //    `currentSettings` may still contain a legacy `avatar_encryption_key`
        //    from old data; we ignore it intentionally — those CIDs will fail
        //    to render since the server has the encrypted bytes.
        void currentSettings;
        const { proxyFetchImage } = require("@/shared/proxyClient");
        const fetchUrl = currentAvatarUrl.startsWith("ipfs://")
          ? currentAvatarUrl
          : `ipfs://${currentAvatarUrl}`;
        const dataUri = await proxyFetchImage(fetchUrl);
        if (cancelled) return;

        const localUri = await cacheAvatarFromDataUri(currentAvatarUrl, dataUri);
        if (!cancelled) {
          setAvatarPreviewUri(localUri);
        }
      } catch (error) {
        console.warn("[GroupProfile] Failed to load avatar preview:", error);
      } finally {
        if (!cancelled) setIsLoadingPreview(false);
      }
    };

    loadPreview();
    return () => {
      cancelled = true;
    };
  }, [showAvatarViewer, conversation?.avatar_url, conversation?.settings, conversationId, userId]);

  // Use group members hook for member management
  const { participantRoles, addMembers, removeMember, promoteToAdmin, demoteToMember } =
    useGroupMembers({
      conversationId,
      currentUserId: userId || "",
    });

  // Check if current user is owner/admin (needed before useGroupRooms)
  const currentUserRole = userId ? participantRoles.get(userId) : undefined;
  const isOwner = conversation?.created_by === userId;
  const isAdmin = isOwner || currentUserRole === "OWNER" || currentUserRole === "ADMIN";
  // Whether the membership is what the members signed, read once for the
  // badge and the finding's card; only an admin or owner is shown either.
  const membership = useGroupState(isAdmin ? conversationId : undefined);

  // Tier soft-lock: FREE actors can manage groups only when the group fits the
  // FREE tier (private, ≤5 members, and the user owns ≤1 private). Over-limit
  // groups become read-only for FREE users — they can chat, leave, or delete
  // the group but can't modify name/avatar/members/rooms.
  const groupManagementGate = useGroupManagementGate(conversation, userId || undefined);
  // The add-member picker is local, for every group: the server
  // knows no friendships since DMs left the account plane (a public
  // group's picker asked `group.addable-friends`, which no function serves any more, and
  // drew nobody). Its candidates are this device's friends minus the blocks it holds either
  // way — the one rule the new-group pickers use (`createGroupCandidates`); members and
  // pending invitees are the modal's `excludeUserIds`. Whoever may still not be invited (a
  // person who blocked the group, a banned one) is the admission's to refuse, by name:
  // participant-add's USER_BLOCKED / USER_BANNED_FROM_GROUP (handleFailedParticipantOp), a
  // private group's own rules (GroupRuleError, below).
  // The group's kind, read fresh: the Space card exists only in a public group.
  // Null until read; a read that failed is its own fact (`groupKindFailed`): no Space
  // strip, and the unban toast says nothing that depends on the kind.
  const [isPrivateGroup, setIsPrivateGroup] = useState<boolean | null>(null);
  const [protectionOpen, setProtectionOpen] = useState(false);
  const [groupKindFailed, setGroupKindFailed] = useState(false);
  const groupKindInfra = useInfra();
  useEffect(() => {
    if (!conversationId || !groupKindInfra) return;
    let live = true;
    setGroupKindFailed(false);
    isPrivateGroupIn(freshReader(groupKindInfra.db), conversationId).then(
      v => {
        if (live) setIsPrivateGroup(v);
      },
      err => {
        logger.error("group_profile.group_kind_read_failed", {
          conversationId,
          error: err instanceof Error ? err.message : String(err),
        });
        if (!live) return;
        setIsPrivateGroup(null);
        setGroupKindFailed(true);
      },
    );
    return () => {
      live = false;
    };
  }, [conversationId, groupKindInfra]);
  const selfOnly = useMemo(() => (userId ? [userId] : []), [userId]);
  const { friends: localFriends } = useFriends({
    userId: userId || "",
    excludeUserIds: selfOnly,
  });
  const {
    blockedUsers,
    blockedByUsers,
    read: blocksRead,
    error: blocksError,
    retry: retryBlocks,
  } = useBlockedUsersContext();
  // MUTATION: a picker that asks the server again — no function answers, and it is empty.
  const addableUserIds = useMemo(
    () =>
      createGroupCandidates(localFriends, { blockedUsers, blockedByUsers }).map(
        f => f.user_id as string,
      ),
    [localFriends, blockedUsers, blockedByUsers],
  );
  // While the gate is still resolving (tier lookup + count queries), give the
  // user the benefit of the doubt — assume they can edit. Otherwise an admin/
  // VIP would see the locked affordances + soft-lock banner flash for a few
  // hundred ms on every screen open. The chokepoints in useConversation /
  // useGroupMembers re-run their own assertions defensively.
  const canEdit = isAdmin && (groupManagementGate.loading || groupManagementGate.canManage);
  /** True when the user has the role to manage but tier locks them out. Drives
   *  lock affordances. Suppressed while the gate is still resolving so we
   *  don't flash a "locked" UI for users who actually have access. */
  const isManagementSoftLocked =
    isAdmin && !groupManagementGate.loading && !groupManagementGate.canManage;
  const [upgradeReason, setUpgradeReason] = useState<UpgradeReason | null>(null);
  const { tier: viewerTier, tierKnown: viewerTierKnown } = useSubscription(userId || undefined);

  // Incoming join requests for public groups (only relevant for admins)
  const { incomingJoinRequests, approveJoinRequest, rejectJoinRequest } = useMessageRequests({
    userId: userId || "",
    enableRealtime: true,
  });
  // The group's ban list: the admins', read from the local database.
  const groupBans = useGroupBans({ conversationId, currentUserId: userId || "" });
  const [banTarget, setBanTarget] = useState<{
    userId: string;
    name: string;
    isMember: boolean;
  } | null>(null);
  const [bannedBusyUserId, setBannedBusyUserId] = useState<string | null>(null);
  const joinRequestsForThisGroup = useMemo(
    () => incomingJoinRequests.filter(r => r.conversation_id === conversationId),
    [incomingJoinRequests, conversationId],
  );
  const [joinRequestBusyUserId, setJoinRequestBusyUserId] = useState<string | null>(null);

  const handleApproveJoinRequest = useCallback(
    async (requesterUserId: string) => {
      try {
        setJoinRequestBusyUserId(requesterUserId);
        await approveJoinRequest(conversationId, requesterUserId);
      } catch (err) {
        showAlert(
          "Error",
          formatUserError(
            humanizeError(err, {
              message: "Couldn't approve the request. Try again.",
              code: "GRP-001",
            }),
          ),
        );
      } finally {
        setJoinRequestBusyUserId(null);
      }
    },
    [approveJoinRequest, conversationId],
  );

  const handleRejectJoinRequest = useCallback(
    async (requesterUserId: string) => {
      try {
        setJoinRequestBusyUserId(requesterUserId);
        await rejectJoinRequest(conversationId, requesterUserId);
      } catch (err) {
        showAlert(
          "Error",
          formatUserError(
            humanizeError(err, {
              message: "Couldn't reject the request. Try again.",
              code: "GRP-002",
            }),
          ),
        );
      } finally {
        setJoinRequestBusyUserId(null);
      }
    },
    [rejectJoinRequest, conversationId],
  );

  // Ban: BanFromGroupDialog has asked, naming the person; a join
  // request is declined and a member removed by the same write.
  const handleConfirmBan = useCallback(
    async (targetUserId: string, alsoBlock: boolean) => {
      const wasMember = banTarget?.isMember ?? false;
      setBanTarget(null);
      try {
        setJoinRequestBusyUserId(targetUserId);
        await groupBans.ban(targetUserId, alsoBlock);
        if (wasMember) await refresh();
      } catch (err) {
        showAlert(
          "Error",
          formatUserError(
            humanizeError(err, {
              message: "Couldn't ban this person. Try again.",
              code: "GRP-027",
            }),
          ),
        );
      } finally {
        setJoinRequestBusyUserId(null);
      }
    },
    [banTarget, groupBans, refresh],
  );

  const handleUnban = useCallback(
    async (targetUserId: string) => {
      // The name the banned row uses, read before the row leaves the list.
      const person = groupBans.bans.find(b => b.user_id === targetUserId) ?? null;
      try {
        setBannedBusyUserId(targetUserId);
        // Written here and queued: a later refusal by the server is said by the
        // outbox's own failure handler, not again here.
        await groupBans.unban(targetUserId);
        // Worded by what the ban stopped in this kind of group; a kind not read (or
        // whose read failed) says only that the ban is lifted.
        showToast(
          unbanToastText(
            knownPeerName(person),
            groupKindFailed || isPrivateGroup === null
              ? null
              : isPrivateGroup
                ? "private"
                : "public",
          ),
          { shielded: true },
        );
      } catch (err) {
        showAlert(
          "Error",
          formatUserError(
            humanizeError(err, {
              message: "Couldn't lift the ban. Try again.",
              code: "GRP-027",
            }),
          ),
        );
      } finally {
        setBannedBusyUserId(null);
      }
    },
    [groupBans, isPrivateGroup, groupKindFailed, showToast],
  );

  // Share / copy buttons for public groups
  const shareUrl = useMemo(
    () =>
      conversation?.slug && ENV.LINK_HOST ? `https://${ENV.LINK_HOST}/${conversation.slug}` : "",
    [conversation?.slug],
  );

  const handleCopyLink = useCallback(async () => {
    if (!shareUrl) return;
    try {
      await Clipboard.setStringAsync(shareUrl);
      showAlert("Copied", "Link copied to clipboard");
    } catch (err) {
      console.error("[GroupProfile] Failed to copy:", err);
    }
  }, [shareUrl]);

  // Debug logging for admin status
  React.useEffect(() => {
    console.log(
      `[GroupProfile] 🔐 Admin check - userId: ${userId}, role: ${currentUserRole}, isOwner: ${isOwner}, isAdmin: ${isAdmin}, rolesMapSize: ${participantRoles.size}`,
    );
  }, [userId, currentUserRole, isOwner, isAdmin, participantRoles]);

  // Debug: log public-group fields so we can verify they came back from the DB
  React.useEffect(() => {
    if (conversation?.conversation_id) {
      console.log(
        `[GroupProfile] 🌐 Public group fields - is_public=${conversation.is_public} (${typeof conversation.is_public}), slug=${conversation.slug ?? "<none>"}`,
      );
    }
  }, [conversation?.conversation_id, conversation?.is_public, conversation?.slug]);

  // Use group rooms hook for room management (after canEdit is determined)
  const {
    rooms,
    loading: roomsLoading,
    createRoom,
    updateRoom,
    deleteRoom,
    refresh: refreshRooms,
  } = useGroupRooms({
    groupConversationId: conversationId,
    currentUserId: userId || "",
    isAdmin: canEdit,
  });

  // Refetch rooms when screen comes into focus (e.g., when navigating back from creating a room)
  useFocusEffect(
    useCallback(() => {
      // Refresh rooms when screen gains focus to show newly created/deleted rooms
      refreshRooms().catch(error => {
        console.error("[GroupProfileScreen] Error refreshing rooms:", error);
      });
    }, [refreshRooms]),
  );

  // Load users who have blocked this group (to exclude from "Add Members" search)
  const loadBlockedUsers = useCallback(async () => {
    if (!conversationId) return;

    try {
      const infra = getLocalFirstInfra();

      const result = await infra.db.getAll<{ user_id: string }>(
        `SELECT DISTINCT user_id FROM group_blocks WHERE conversation_id = ?`,
        [conversationId],
      );

      setUsersWhoBlockedGroup(result.map(r => r.user_id));
    } catch (error) {
      console.error("[GroupProfileScreen] Error loading blocked users:", error);
    }
  }, [conversationId]);

  // Initial load of blocked users
  React.useEffect(() => {
    loadBlockedUsers();
  }, [loadBlockedUsers]);

  // Sent here to add people (createInvitationsNotice): the members
  // chosen with this new group were not invited, and this picker — which asks
  // the server and hides whoever can't be invited — is the way on. Opened once,
  // as soon as this account may add members.
  const addMembersOpenedRef = React.useRef(false);
  React.useEffect(() => {
    if (addMembersParam !== "1" || addMembersOpenedRef.current || !canEdit) return;
    addMembersOpenedRef.current = true;
    loadBlockedUsers();
    setUserSearchVisible(true);
  }, [addMembersParam, canEdit, loadBlockedUsers]);

  // Initialize edited name when entering edit mode or conversation loads
  React.useEffect(() => {
    if (isEditingName && conversation?.name) {
      setEditedName(conversation.name);
    }
  }, [isEditingName, conversation?.name]);

  // Clear optimistic VIP-only override once the server-side row catches up.
  // This is the safety net: if the cluster eventually returns a value that
  // matches the user's intent, drop the override and let the normal flow take
  // over. If it never catches up (write lost), the override naturally times
  // out via the next intentional refresh.
  React.useEffect(() => {
    if (optimisticJoinTiers === null) return;
    if ((conversation?.join_allowed_tiers ?? "") === optimisticJoinTiers) {
      setOptimisticJoinTiers(null);
    }
  }, [optimisticJoinTiers, conversation?.join_allowed_tiers]);

  // Same safety-net for the screenshot-protection optimistic override.
  React.useEffect(() => {
    if (optimisticScreenshotProtection === null) return;
    if (groupScreenshotProtection.enabled === optimisticScreenshotProtection) {
      setOptimisticScreenshotProtection(null);
    }
  }, [optimisticScreenshotProtection, groupScreenshotProtection.enabled]);

  // Same safety-net for the hide-member-list optimistic override.
  React.useEffect(() => {
    if (optimisticHiddenMembers === null) return;
    if (groupHiddenMembers.hidden === optimisticHiddenMembers) {
      setOptimisticHiddenMembers(null);
    }
  }, [optimisticHiddenMembers, groupHiddenMembers.hidden]);

  // The handle as typed differs from the stored one: the drawer saves it on Done.
  const slugChanged = editedSlug.trim() !== (conversation?.slug || "");

  // Whether a handle may be taken: its own format first, then the server.
  const checkSlug = useCallback(
    async (next: string): Promise<{ ok: true } | { ok: false; error: string; taken: boolean }> => {
      const { validateSlug, slugCheckOutcome } = require("@/shared/slug");
      const validationError = validateSlug(next);
      if (validationError) return { ok: false, error: validationError, taken: false };
      const { getLocalFirstInfra } = await import("@/infrastructure/CompositionRoot");
      const result = await getLocalFirstInfra().rpc.invoke<
        { slug: string },
        { status: string; available: boolean }
      >("slug.check-availability", { slug: next });
      // Free, or held by the operator and granted to this account.
      const outcome = slugCheckOutcome(result);
      if (outcome.ok) return { ok: true };
      return {
        ok: false,
        error:
          outcome.reason === "taken" ? "This handle is already taken" : "This handle is reserved",
        taken: true,
      };
    },
    [],
  );

  // Availability shown while typing (debounced). Only a hint: Done asks again.
  React.useEffect(() => {
    if (!isEditDrawerOpen) return;
    const next = editedSlug.trim();
    if (!next || next === conversation?.slug) {
      setSlugCheckState("idle");
      setSlugError(null);
      return;
    }
    setSlugCheckState("checking");
    setSlugError(null);
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const result = await checkSlug(next);
        if (cancelled) return;
        if (result.ok) {
          setSlugCheckState("available");
          setSlugError(null);
        } else {
          setSlugCheckState(result.taken ? "taken" : "invalid");
          setSlugError(result.error);
        }
      } catch (err) {
        // Said by what failed (a suspension is not a network that may come back); Done asks
        // again and says the same if it fails.
        if (cancelled) return;
        logger.warn("group.slug_check_failed", {
          code: (err as { code?: unknown } | null)?.code ?? null,
        });
        setSlugCheckState("failed");
        setSlugError(slugCheckFailureNote(err));
      }
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [isEditDrawerOpen, editedSlug, conversation?.slug, checkSlug]);

  /**
   * Saves the handle when it changed. Returns whether the drawer may close: a
   * handle that is invalid, taken, or could not be checked keeps it open with
   * the reason, rather than closing on a change that was never made.
   */
  const saveSlugIfChanged = useCallback(async (): Promise<boolean> => {
    if (!conversation?.slug) return true;
    const next = editedSlug.trim();
    if (!next || next === conversation.slug) return true;
    setIsSavingSlug(true);
    try {
      let result;
      try {
        result = await checkSlug(next);
      } catch (err) {
        showAlert("Handle not saved", slugCheckFailureNote(err));
        return false;
      }
      if (!result.ok) {
        setSlugCheckState(result.taken ? "taken" : "invalid");
        setSlugError(result.error);
        return false;
      }
      await updateConversation({ slug: next });
      return true;
    } catch (err) {
      const code = (err as Error & { code?: string })?.code;
      if (code === "TIER_GATE_GROUP_MANAGEMENT") {
        setUpgradeReason("group-management");
        return true;
      }
      showAlert("Error", "Failed to update handle");
      return false;
    } finally {
      setIsSavingSlug(false);
    }
  }, [conversation?.slug, editedSlug, checkSlug, updateConversation]);

  // Handle name edit - auto save on blur
  const handleSaveName = useCallback(async () => {
    const trimmedName = editedName.trim();

    // If name is empty, show alert and don't save
    if (!trimmedName) {
      showAlert("Invalid Name", "Group name cannot be empty. Please enter a name.");
      return;
    }

    // If name hasn't changed, just exit edit mode
    if (trimmedName === conversation?.name) {
      setIsEditingName(false);
      return;
    }

    try {
      await updateConversation({ name: trimmedName });
      setIsEditingName(false);
    } catch (error) {
      const code = (error as Error & { code?: string })?.code;
      // Reset state regardless of failure mode so we don't leave a half-edited input.
      setEditedName(conversation?.name || "");
      setIsEditingName(false);
      if (code === "TIER_GATE_GROUP_MANAGEMENT") {
        setUpgradeReason("group-management");
        return;
      }
      console.error("[GroupProfile] Error updating name:", error);
      showAlert("Error", "Failed to update group name");
    }
  }, [conversation, editedName, updateConversation]);

  const handleSaveDescription = useCallback(async () => {
    const trimmedDescription = editedDescription.trim();

    // If description hasn't changed, just exit edit mode
    if (trimmedDescription === (conversation?.description || "")) {
      setIsEditingDescription(false);
      return;
    }

    try {
      // `null`, not `undefined`, when the field is emptied. `undefined` means
      // "not provided" and does not survive JSON, so clearing a description used
      // to reach the server as an empty change set and come back
      // VALIDATION_FAILED — the description simply stayed. `null` is a value and
      // clears the column, the same way avatar removal already works.
      await updateConversation({ description: trimmedDescription || (null as any) });
      setIsEditingDescription(false);
    } catch (error) {
      const code = (error as Error & { code?: string })?.code;
      setEditedDescription(conversation?.description || "");
      setIsEditingDescription(false);
      if (code === "TIER_GATE_GROUP_MANAGEMENT") {
        setUpgradeReason("group-management");
        return;
      }
      console.error("[GroupProfile] Error updating description:", error);
      showAlert("Error", "Failed to update group description");
    }
  }, [conversation, editedDescription, updateConversation]);

  // Handle avatar removal
  const handleRemoveAvatar = useCallback(async () => {
    if (!canEdit) {
      if (isManagementSoftLocked) setUpgradeReason("group-management");
      return;
    }

    try {
      setIsUpdatingAvatar(true);

      // Parse current settings
      const currentSettings = conversation?.settings
        ? typeof conversation.settings === "string"
          ? JSON.parse(conversation.settings)
          : conversation.settings
        : {};

      // Remove avatar encryption key if it exists
      const { avatar_encryption_key: _, ...updatedSettings } = currentSettings;

      // updateConversation does an optimistic local merge — no need to
      // call refresh() (which would flip loading=true and remount the
      // screen, visibly "refreshing" the drawer).
      await updateConversation({
        avatar_url: null as any, // Cast to any to allow null
        settings: JSON.stringify(updatedSettings),
      });
    } catch (error) {
      console.error("[GroupProfile] Error removing avatar:", error);
      // Defer Alert so the drawer's modal stack settles.
      setTimeout(() => showAlert("Error", "Failed to remove avatar"), 350);
    } finally {
      setIsUpdatingAvatar(false);
    }
  }, [canEdit, conversation?.settings, updateConversation]);

  // Handle image picker
  const pickImage = useCallback(async () => {
    try {
      // The system picker returns only the photo the user picks and needs no
      // library permission (as in useAttachmentPicker).
      const result = await launchImageLibraryAsync({
        mediaTypes: ["images"],
        allowsMultipleSelection: false,
        quality: 0.8,
      });

      if (!result.canceled && result.assets && result.assets[0]) {
        setIsUpdatingAvatar(true);
        const asset = result.assets[0];

        try {
          // Group avatars are uploaded as plaintext IPFS bytes.
          // Both private and public groups use the same path — for public
          // groups we mirror the CID into `public_avatar_cid` so
          // the discovery list and web preview can find it without needing
          // to query the conversation as a member.
          const attachmentManager = getAttachmentManager();
          const uploaded = await attachmentManager.uploadPublicImage({
            uri: await downscaleAvatar(asset),
            filename: `group_avatar_${conversationId}_${Date.now()}.jpg`,
          });

          if (!uploaded.cid) {
            throw new Error("Upload response missing CID");
          }

          // Strip any legacy `avatar_encryption_key` left over from the old
          // encrypted upload path. Without this, UserAvatar would still try
          // (and fail) to decrypt the new plaintext CID with a stale key.
          const currentSettings = conversation?.settings
            ? typeof conversation.settings === "string"
              ? JSON.parse(conversation.settings)
              : conversation.settings
            : {};
          // Strip the legacy field by intentionally excluding it from the spread.
          const cleanedSettings = { ...currentSettings };
          delete cleanedSettings.avatar_encryption_key;

          const updates: any = {
            avatar_url: uploaded.cid,
            settings: JSON.stringify(cleanedSettings),
          };

          if (conversation?.is_public) {
            updates.public_avatar_cid = uploaded.cid;
          }

          // updateConversation does an optimistic local merge, so the
          // avatar reflects immediately. No `refresh()` here — that would
          // call loadConversation() which flips `loading: true`, triggering
          // the screen's early-return guard and remounting the drawer mid-
          // upload (visually felt like the modal "refreshing").
          await updateConversation(updates);
        } catch (error) {
          console.error("[GroupProfile] Error uploading avatar:", error);
          const errorMessage = formatUserError(
            humanizeError(error, {
              message: "Couldn't update the group photo. Try again.",
              code: "GRP-003",
            }),
          );
          // Defer the Alert so the drawer's modal stack settles first.
          setTimeout(() => showAlert("Error", errorMessage), 350);
        } finally {
          setIsUpdatingAvatar(false);
        }
      }
    } catch (error) {
      console.error("[GroupProfile] Error picking image:", error);
      showAlert("Error", "Failed to pick image");
      setIsUpdatingAvatar(false);
    }
  }, [
    conversationId,
    updateConversation,
    refresh,
    conversation?.settings,
    conversation?.is_public,
  ]);

  // Handle avatar change
  const handleChangeAvatar = useCallback(() => {
    if (!canEdit) {
      if (isManagementSoftLocked) {
        setUpgradeReason("group-management");
        return;
      }
      showAlert("Permission Denied", "Only admins can change the group avatar");
      return;
    }

    const hasCustomAvatar = !!conversation?.avatar_url;

    if (hasCustomAvatar) {
      showAlert("Group Avatar", "Would you like to change or remove the group avatar?", [
        { text: "Cancel", style: "cancel" },
        { text: "Remove Photo", style: "destructive", onPress: handleRemoveAvatar },
        { text: "Change Photo", onPress: pickImage },
      ]);
    } else {
      pickImage();
    }
  }, [
    canEdit,
    isManagementSoftLocked,
    conversation?.avatar_url,
    conversationId,
    handleRemoveAvatar,
    pickImage,
  ]);

  // Handle add members
  const handleAddMembers = useCallback(
    async (selectedUsers: User[]) => {
      if (!userId || !conversation || selectedUsers.length === 0) return;

      try {
        const addedCount = await addMembers(selectedUsers);
        await refresh();
        setUserSearchVisible(false);
        // Queued, not answered: the server takes or refuses the admission WHOLE later (a person
        // who blocked the group refuses it for everyone, naming nobody: GRP-020). So the alert
        // says what is true now — invitations on their way — never "added".
        // MUTATION: "N member(s) added" — then "Nobody was added" a moment later.
        if (addedCount > 0) {
          showAlert(
            "Invitations on their way",
            `${addedCount === 1 ? "1 person" : `${addedCount} people`} invited. If one of them can't be added, nobody is, and you'll be told.`,
          );
        } else {
          showAlert("Info", "All selected users are already members");
        }
      } catch (error) {
        const code = (error as Error & { code?: string })?.code;
        if (code === "TIER_GATE_GROUP_MANAGEMENT") {
          setUpgradeReason("group-management");
          setUserSearchVisible(false);
          return;
        }
        if (code === TIER_GATE_MEMBER_CAP) {
          // Thrown by useGroupMembers.addMembers before anything is queued
          // (assertGroupHasRoomFor): the group is full on its OWNER's plan, so
          // the owner is offered the upgrade and an admin is told whose it is.
          setUserSearchVisible(false);
          if (isOwner) setUpgradeReason("member-cap");
          else showAlert("Group is full", formatUserError(groupFull(FREE_GROUP_MEMBER_LIMIT)));
          return;
        }
        // The group's own ceiling, which no plan lifts: a
        // public group's (assertGroupHasRoomFor), a private group's from its chain
        // rules (GroupRuleError GROUP_FULL). Said with its number; no upgrade offered.
        if (error instanceof GroupMaxMembersError) {
          setUserSearchVisible(false);
          showAlert("Group is full", formatUserError(groupAtMaxMembers(error.limit, "public")));
          return;
        }
        if (error instanceof GroupRuleError && error.reason === "GROUP_FULL") {
          setUserSearchVisible(false);
          showAlert(
            "Group is full",
            formatUserError(groupAtMaxMembers(PRIVATE_GROUP_MAX_MEMBERS, "private")),
          );
          return;
        }
        // A private group past five on its owner's plan (the chain's T-CAP): told
        // as the server's group_full is.
        if (error instanceof GroupRuleError && error.reason === "GROUP_TIER_CAP") {
          setUserSearchVisible(false);
          if (isOwner) setUpgradeReason("member-cap");
          else showAlert("Group is full", formatUserError(groupFull(FREE_GROUP_MEMBER_LIMIT)));
          return;
        }
        // A private group's own rules refuse a banned invitee before anything is signed
        // (GroupRuleError GROUP_INVITEE_BANNED): told as the server's refusal is, by name
        // ("Failed to add members").
        // MUTATION: the generic alert — the admin is not told the person is banned.
        if (error instanceof GroupRuleError && error.reason === "GROUP_INVITEE_BANNED") {
          setUserSearchVisible(false);
          showAlert("Can't add", formatUserError(groupAddInviteeBanned));
          return;
        }
        console.error("[GroupProfile] Error adding members:", error);
        showAlert("Error", "Failed to add members");
      }
    },
    [conversation, refresh, userId, addMembers, isOwner],
  );

  // Handle remove member
  const handleRemoveMember = useCallback(
    async (memberId: string, memberName: string) => {
      if (!canEdit) {
        if (isManagementSoftLocked) {
          setUpgradeReason("group-management");
          return;
        }
        showAlert("Permission Denied", "Only admins can remove members");
        return;
      }

      showAlert("Remove Member", `Are you sure you want to remove ${memberName} from this group?`, [
        {
          text: "Cancel",
          style: "cancel",
        },
        {
          text: "Remove",
          style: "destructive",
          onPress: async () => {
            try {
              setIsManageMemberLoading(true);
              await removeMember(memberId);
              await refresh();
              setManagingMember(null);
              // Defer to avoid the MemberManagementModal-vs-Alert race
              // that hard-freezes the UI on iOS.
              setTimeout(() => showAlert("Success", "Member removed"), 350);
            } catch (error) {
              console.error("[GroupProfile] Error removing member:", error);
              setManagingMember(null);
              setTimeout(() => showAlert("Error", "Failed to remove member"), 350);
            } finally {
              setIsManageMemberLoading(false);
            }
          },
        },
      ]);
    },
    [canEdit, refresh, removeMember],
  );

  // Ban a member: closes the member sheet, then asks in the ban dialog. The
  // dialog opens after the sheet has gone, as the removal's success alert does: iOS
  // deadlocks the modal stack when one modal mounts while another animates out.
  const handleBanMember = useCallback((memberId: string, memberName: string) => {
    setManagingMember(null);
    setTimeout(() => setBanTarget({ userId: memberId, name: memberName, isMember: true }), 350);
  }, []);

  // Handle promote member to admin
  const handlePromoteToAdmin = useCallback(
    async (memberId: string, memberName: string) => {
      try {
        setIsManageMemberLoading(true);
        await promoteToAdmin(memberId);
        // Note: loadParticipantRoles() is already called inside promoteToAdmin
        setManagingMember(null);
        // Defer the success Alert so the MemberManagementModal has time to
        // fully dismiss first. iOS deadlocks the modal stack if a new system
        // alert tries to mount while the previous modal is still animating
        // out — the symptom is a hard UI freeze that requires force-quitting.
        setTimeout(() => showAlert("Success", `${memberName} is now an admin`), 350);
      } catch (error) {
        const code = (error as Error & { code?: string })?.code;
        setManagingMember(null);
        // Tier gate (target is FREE) — not an error condition, a paywall. The
        // modal already disables the affordance for FREE members; this fires
        // only on a stale tier or a modified client.
        if (code === "TIER_GATE_ADMIN_REQUIRES_PAID") {
          setTimeout(
            () =>
              showAlert("Premium required", "Only Premium or VIP members can be made an admin."),
            350,
          );
          return;
        }
        console.error("[GroupProfile] Error promoting member:", error);
        setTimeout(
          () =>
            showAlert("Error", error instanceof Error ? error.message : "Failed to promote member"),
          350,
        );
      } finally {
        setIsManageMemberLoading(false);
      }
    },
    [promoteToAdmin],
  );

  // Handle demote admin to member
  const handleDemoteToMember = useCallback(
    async (memberId: string, memberName: string) => {
      try {
        setIsManageMemberLoading(true);
        await demoteToMember(memberId);
        // Note: loadParticipantRoles() is already called inside demoteToMember
        setManagingMember(null);
        setTimeout(() => showAlert("Success", `${memberName} is no longer an admin`), 350);
      } catch (error) {
        console.error("[GroupProfile] Error demoting member:", error);
        setManagingMember(null);
        setTimeout(
          () =>
            showAlert("Error", error instanceof Error ? error.message : "Failed to demote member"),
          350,
        );
      } finally {
        setIsManageMemberLoading(false);
      }
    },
    [demoteToMember],
  );

  // Handle cancel pending invitation
  const handleCancelInvitation = useCallback(
    async (targetUserId: string, displayName: string) => {
      if (!canEdit) {
        if (isManagementSoftLocked) {
          setUpgradeReason("group-management");
          return;
        }
        showAlert("Permission Denied", "Only admins can cancel invitations");
        return;
      }

      showAlert(
        "Cancel Invitation",
        `Are you sure you want to cancel the invitation for ${displayName}?`,
        [
          {
            text: "No",
            style: "cancel",
          },
          {
            text: "Yes, Cancel",
            style: "destructive",
            onPress: async () => {
              try {
                setCancellingUserId(targetUserId);
                await cancelInvitation(targetUserId);
                showAlert("Success", "Invitation cancelled");
              } catch (error) {
                console.error("[GroupProfile] Error cancelling invitation:", error);
                showAlert("Error", "Failed to cancel invitation");
              } finally {
                setCancellingUserId(null);
              }
            },
          },
        ],
      );
    },
    [canEdit, cancelInvitation],
  );

  // Handle leave group (or delete if admin/owner)
  // Eligible successors when the OWNER leaves = other members whose
  // role is ADMIN (already paid-tier + vetted; the server re-checks).
  const adminCandidates = useMemo(
    () =>
      participants.filter(
        p => p.user_id && p.user_id !== userId && participantRoles.get(p.user_id) === "ADMIN",
      ),
    [participants, participantRoles, userId],
  );

  // Leave / delete / transfer-then-leave runs through the ONE canonical flow,
  // shared with the chat-list swipe (useGroupExitFlow): owner+admins → successor
  // picker; owner-alone → delete for everyone; admin/member → self-leave. onExit
  // returns to the tabs after the action commits. The button label below still
  // reads adminCandidates (presentation only) to preview "Leave and Delete".
  const groupExit = useGroupExitFlow({
    userId: userId ?? null,
    // Pop to the existing (tabs) root, not a fresh (tabs) instance —
    // this fires after leave/delete with GroupProfile pushed on top of the tabs.
    onExit: () => exitToTabs(router),
  });

  const handleLeaveGroup = useCallback(() => {
    if (conversationId) void groupExit.requestGroupExit(conversationId);
  }, [conversationId, groupExit]);

  // Exclude: current participants + pending invitations + users who blocked this group
  // NOTE: Must be before early returns to maintain hooks order
  const excludeUserIds = useMemo(() => {
    const ids = new Set<string>();
    participants.forEach(p => p.user_id && ids.add(p.user_id));
    pendingUsers.forEach(p => p.user_id && ids.add(p.user_id));
    usersWhoBlockedGroup.forEach(id => ids.add(id));
    return Array.from(ids);
  }, [participants, pendingUsers, usersWhoBlockedGroup]);

  // Group calling
  const call = useCall({ userId: userId || "", conversationId, autoInitialize: false });

  // Start a Space: OWNER/ADMIN on a paid tier. The server checks both. A tier
  // this device has RESOLVED as FREE is shown the upgrade path here; a tier not
  // resolved yet is not read as FREE — the server's answer decides, and its
  // TIER_GATE is shown by the call overlay.
  const handleStartSpace = useCallback(() => {
    if (!isAdmin) return;
    if (userId && subscriptionService.peekTier(userId) === "FREE") {
      setUpgradeReason("space-host");
      return;
    }
    if (!call.manager) {
      showAlert("Space", formatUserError(callsNotUpYetError()));
      return;
    }
    // Navigate to call screen immediately for responsive UX; the start runs in
    // the background and a refusal is shown by the call overlay.
    router.navigate({
      pathname: "/call/[id]" as any,
      params: { id: conversationId, callType: "GROUP_VIDEO" },
    });
    call.initiateGroupCall().catch(err => {
      console.error("[GroupProfileScreen] Starting a Space failed:", err);
      showAlert(
        "Space",
        formatUserError(
          humanizeError(err, { message: "Couldn't start the Space. Try again.", code: "CALL-002" }),
        ),
      );
    });
  }, [isAdmin, userId, call, router, conversationId]);

  // Join the group's live Space (or rejoin it).
  const handleRejoinCall = useCallback(() => {
    if (!liveSpace) return;
    router.navigate({
      pathname: "/call/[id]" as any,
      params: {
        id: conversationId,
        callType: "GROUP_VIDEO",
        rejoin: "true",
        callId: liveSpace.space_id,
      },
    });
  }, [liveSpace, router, conversationId]);

  // The Rooms tab and its full-screen page ("See all N"), whose create/edit/manage sheets
  // are the hook's own.
  const roomsTab = useRoomManagement({
    rooms,
    isAdmin: canEdit,
    // Read only for members: a public group's rooms alone.
    canSetReadOnly: isPrivateGroup === false,
    isLoading: roomsLoading,
    background: theme.colors.background,
    onCreateRoom: async (name, emoji, description, postingAdminsOnly) => {
      await createRoom(name, emoji, description, postingAdminsOnly);
    },
    onUpdateRoom: updateRoom,
    onDeleteRoom: deleteRoom,
    onRoomPress: room => {
      // Set the pending room selection and go back to chat
      // ChatScreen will pick up the pending selection via useFocusEffect
      // This avoids stacking duplicate screens (Chat -> GroupInfo -> Chat -> ...)
      setPendingRoomSelection(room.conversation_id);
      if (router.canGoBack()) {
        router.back();
      } else {
        // Fallback if we can't go back (e.g., deep linked)
        router.replace(`/chat/${conversationId}?roomConversationId=${room.conversation_id}`);
      }
    },
  });

  if (loading) {
    return (
      <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
        <Stack.Screen options={{ headerShown: false }} />
        <View style={styles.loadingContainer}>
          {loadingSpinnerShown ? <Spinner size={32} /> : null}
        </View>
      </View>
    );
  }

  if (!conversation) {
    return (
      <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
        <Stack.Screen options={{ headerShown: false }} />
        <View style={styles.errorContainer}>
          <IconSymbol name="person.2.slash" size={60} color={theme.colors.textSecondary} />
          <Text style={[styles.errorTitle, { color: theme.colors.text }]}>Group not found</Text>
          <Text style={[styles.errorSubtitle, { color: theme.colors.textSecondary }]}>
            This group may have been deleted or you no longer have access.
          </Text>
          <MotionPressable
            style={[styles.errorBackButton, { backgroundColor: theme.colors.primary }]}
            accessibilityRole="button"
            onPress={() => {
              if (router.canGoBack()) {
                router.back();
              } else {
                router.replace("/(tabs)");
              }
            }}
          >
            <Text style={styles.errorBackButtonText}>Go Back</Text>
          </MotionPressable>
        </View>
      </View>
    );
  }

  const groupName = conversation.name || "Group";

  // When the admin has hidden the member list, a member who is not an admin
  // or the owner has no Members tab at all (the chat header still shows the member
  // count). Admins and the owner always have it.
  const membersVisible = isAdmin || !(optimisticHiddenMembers ?? groupHiddenMembers.hidden);

  const isOwnerRole = isOwner || currentUserRole === "OWNER";
  const isAdminRole = isOwnerRole || currentUserRole === "ADMIN";
  const isPublic = Number(conversation?.is_public) === 1;
  // The group's pills, one neutral look in sentence case, each with its coloured icon
  // and its tap that says what it means ("uniform pills").
  const groupPills: {
    key: string;
    label: string;
    icon: React.ComponentProps<typeof IconSymbol>["name"];
    color: string;
    shielded: boolean;
    onPress: () => void;
  }[] = [
    ...(isAdminRole
      ? [
          {
            key: "role",
            label: isOwnerRole ? "Owner" : "Admin",
            icon: "checkmark.seal.fill" as const,
            color: theme.colors.primary,
            shielded: true,
            onPress: () =>
              showAlert(
                isOwnerRole ? "Group Owner" : "Group Admin",
                isOwnerRole
                  ? "You created this group. As the owner you can manage settings, members, rooms, and delete the group."
                  : "You are an admin of this group. You can manage settings, members, and rooms but cannot delete the group.",
              ),
          },
        ]
      : []),
    ...(isPublic
      ? [
          {
            key: "public",
            label: "Public",
            icon: (Platform.OS === "android" ? "globe" : "network") as "globe" | "network",
            color: "#10B981",
            shielded: true,
            // What a public group protects, and how many it holds: the chat's own sheet.
            onPress: () => setProtectionOpen(true),
          },
        ]
      : []),
    // A private group has its own badge: the kind is said by a badge on both
    // kinds, never by a line under them; how many members, by the Members tab.
    ...(isPrivateGroup === true
      ? [
          {
            key: "private",
            label: "Private",
            icon: "lock.fill" as const,
            color: theme.colors.accent,
            shielded: true,
            onPress: () => setProtectionOpen(true),
          },
        ]
      : []),
    ...(groupScreenshotProtection.enabled
      ? [
          {
            key: "screenshot",
            label: "Screenshot protected",
            icon: "camera.metering.none" as const,
            color: theme.colors.primary,
            shielded: false,
            onPress: () =>
              showAlert(
                "Screenshot Block",
                "Screenshots and screen recordings are blocked for all members while this group chat is open. The group's owner and admins control this setting.",
              ),
          },
        ]
      : []),
  ];

  const groupAvatar = (size: number) =>
    isUpdatingAvatar ? (
      <View
        style={[
          styles.avatarLoadingContainer,
          { width: size, height: size, borderRadius: GROUP_AVATAR_RADIUS },
        ]}
      >
        <Spinner size={24} />
      </View>
    ) : (
      <UserAvatar
        avatarUrl={conversation.avatar_url}
        size={size}
        variant="rounded"
        displayName={groupName}
        userId={userId || undefined}
        isGroupAvatar
      />
    );

  const openMemberProfile = (member: User) => {
    if (member.user_id && member.user_id !== userId) {
      router.push(`/profile/${member.user_id}?fromConversation=${id}`);
    }
  };
  const openAddMember = () => {
    loadBlockedUsers();
    setUserSearchVisible(true);
  };
  // The ban list: owner and admins only, on the tab and on the full screen.
  const bannedSection = canEdit ? (
    <BannedMembersSection
      bans={groupBans.bans}
      visible={groupBans.visible}
      busyUserId={bannedBusyUserId}
      onUnban={handleUnban}
      viewerUserId={userId ?? null}
      theme={theme}
    />
  ) : null;

  // The group's own tabs after Media and Files: Members (none for a member when
  // the list is hidden), with the ban list at its end for the owner and admins; Rooms.
  const groupTabs: SharedExtraTab[] = [
    ...(membersVisible
      ? [
          {
            key: "members",
            label: "Members",
            count: participants.length,
            panel: (
              <View>
                <MembersSection
                  members={participants}
                  currentUserId={userId}
                  participantRoles={participantRoles}
                  ownerUserId={groupOwnerId(conversation)}
                  canEdit={canEdit}
                  onAddMember={openAddMember}
                  onManageMember={setManagingMember}
                  onMemberPress={openMemberProfile}
                  onSeeAll={() => setAllMembersOpen(true)}
                  theme={theme}
                />
                {/* The group's ban list: owner and admins only, from the
                    local database; drawn only when someone is banned. */}
                {bannedSection}
              </View>
            ),
          },
        ]
      : []),
    {
      key: "rooms",
      label: "Rooms",
      count: roomsLoading ? undefined : rooms.length,
      panel: roomsTab.panel,
    },
  ];

  return (
    <View style={[styles.container, { backgroundColor: "transparent" }]}>
      <Stack.Screen options={{ headerShown: false }} />
      <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
        {isDark && <AnimatedStarsBackground />}

        <Animated.ScrollView
          ref={scroll.scrollRef}
          onScroll={scroll.onScroll}
          scrollEventThrottle={16}
          style={styles.scrollView}
          contentContainerStyle={[
            styles.scrollContent,
            { minHeight: viewportHeight + titleAvatarScroll.to },
          ]}
          onLayout={scroll.onLayout}
          onContentSizeChange={scroll.onContentSizeChange}
          showsVerticalScrollIndicator={false}
        >
          {/* ===== The cover hero, as the friend profile's: the group's own
              picture blurred as the cover, its rounded-square avatar (with the LIVE badge),
              the name, the @handle and link, the members line, the description, the
              "Signed membership" line and the pills, then the actions. Every picture and
              word inside its shield (the hero's own, and here). Editing is in the drawer
              behind Settings. ===== */}
          <ProfileCoverHero
            testID="group-profile-card"
            scroll={scroll}
            coverHeight={coverHeight}
            avatarShape="rounded"
            // A live Space rings the avatar red, as the chat header does.
            accentColor={hasActiveCall ? LIVE_RING_RED : null}
            // A group's hero is centred: the avatar, the name and the lines under it.
            align="center"
            keepIdentity
            avatarCollapse={{ ...titleAvatarScroll, toSize: TITLE_AVATAR_SIZE }}
            source={{
              avatarUrl: conversation.avatar_url,
              displayName: groupName,
              userId: userId || undefined,
              isGroupAvatar: true,
            }}
            avatarOverlay={
              <>
                {isUpdatingAvatar ? (
                  <View style={styles.heroAvatarUpdating}>
                    <Spinner size={24} />
                  </View>
                ) : null}
                {hasActiveCall ? <GroupLiveBadge /> : null}
              </>
            }
            onAvatarPress={
              hasActiveCall
                ? handleRejoinCall
                : !isUpdatingAvatar && conversation.avatar_url
                  ? () => setShowAvatarViewer(true)
                  : undefined
            }
            name={groupName}
            bio={conversation.description || null}
            underName={
              <>
                {isPublic && !!conversation?.slug && (
                  <View style={styles.identityRow}>
                    {/* The handle is read here; copying is the link's, below. */}
                    <PrivacyShield kind="text">
                      <Text style={[styles.identityHandle, { color: theme.colors.textSecondary }]}>
                        @{conversation.slug}
                      </Text>
                    </PrivacyShield>
                  </View>
                )}

                {/* The public group's link, under its handle: the text and a copy
                    button. */}
                {isPublic && !!conversation?.slug && (
                  <View style={styles.shareLinkRow}>
                    <PrivacyShield kind="text">
                      <Text
                        style={[styles.shareLinkText, { color: theme.colors.textSecondary }]}
                        numberOfLines={1}
                      >
                        {shareUrl.replace(/^https:\/\//, "")}
                      </Text>
                    </PrivacyShield>
                    <MotionPressable
                      feedback="opacity"
                      onPress={handleCopyLink}
                      hitSlop={10}
                      accessibilityRole="button"
                      accessibilityLabel="Copy link"
                    >
                      <IconSymbol name="doc.on.doc" size={16} color={theme.colors.primary} />
                    </MotionPressable>
                  </View>
                )}
              </>
            }
            // The badges come after the bio: what the group is, then its marks.
            underBio={
              <>
                {/* The small "Signed membership" line (admins and the owner only), then the
                    pills: Owner/Admin, Public, Screenshot protected. */}
                {(isAdmin || groupPills.length > 0) && (
                  <View style={styles.metaRow}>
                    <GroupMembershipPill view={membership} canManage={isAdmin} />
                    {groupPills.length > 0 && (
                      <View style={styles.pillRow}>
                        {groupPills.map(pill => {
                          const node = (
                            <MotionPressable
                              key={pill.key}
                              feedback="opacity"
                              onPress={pill.onPress}
                              accessibilityRole="button"
                              style={[
                                styles.uniformPill,
                                {
                                  backgroundColor: theme.colors.surface,
                                  borderColor: theme.colors.border,
                                },
                              ]}
                            >
                              <IconSymbol name={pill.icon} size={12} color={pill.color} />
                              <Text style={[styles.uniformPillText, { color: theme.colors.text }]}>
                                {pill.label}
                              </Text>
                            </MotionPressable>
                          );
                          return pill.shielded ? (
                            <PrivacyShield key={pill.key} kind="avatar" coverBorderRadius={999}>
                              {node}
                            </PrivacyShield>
                          ) : (
                            node
                          );
                        })}
                      </View>
                    )}
                  </View>
                )}
              </>
            }
          >
            {/* ===== The actions, as the friend's (the same order): Space first (the live
                one to join, red; or Start for an owner/admin), then Mute, Search, and
                Settings for admins (it opens the edit drawer). Spaces exist only in PUBLIC
                groups: a private group's screen has no Space button at all,
                and none is drawn until the group's kind is read. ===== */}
            <View style={styles.actionRow}>
              <ProfileCoverActions
                testID="group-profile-actions"
                buttons={[
                  ...(isPrivateGroup !== false
                    ? []
                    : hasActiveCall
                      ? [
                          {
                            key: "space",
                            kind: "primary" as const,
                            icon: "video.fill" as const,
                            label: "Join Live",
                            color: theme.colors.error,
                            onPress: handleRejoinCall,
                          },
                        ]
                      : isAdmin
                        ? [
                            {
                              key: "space",
                              kind: "pill" as const,
                              icon: "video.fill" as const,
                              label: "Space",
                              color: theme.colors.primary,
                              onPress: handleStartSpace,
                            },
                          ]
                        : []),
                  {
                    key: "mute",
                    // Labelled when nothing wider shares the row (ProfileCoverActions).
                    kind: "icon",
                    icon: isMuted ? "bell.slash.fill" : "bell.fill",
                    label: isMuted ? "Muted" : "Mute",
                    color: isMuted ? "#10B981" : "#9CA3AF",
                    onPress: () => {
                      if (isMuted) {
                        unmute();
                      } else {
                        showAlert("Mute Notifications", "Choose how long to mute this group", [
                          ...MUTE_DURATIONS.map(duration => ({
                            text: duration.label,
                            onPress: () => mute(duration),
                          })),
                          { text: "Cancel", style: "cancel" as const },
                        ]);
                      }
                    },
                  },
                  ...(isAdmin
                    ? [
                        {
                          key: "settings",
                          kind: "icon" as const,
                          // The soft lock shows on the button itself and offers the upgrade.
                          icon: isManagementSoftLocked
                            ? ("lock.fill" as const)
                            : ("gearshape.fill" as const),
                          // An icon button reads its label aloud: the lock is said in it.
                          label: isManagementSoftLocked
                            ? "Settings, locked: upgrade to manage the group"
                            : "Settings",
                          color: isManagementSoftLocked ? "#F59E0B" : theme.colors.primary,
                          onPress: () => {
                            if (isManagementSoftLocked) {
                              setUpgradeReason("group-management");
                              return;
                            }
                            // Seed editor state so the drawer opens with current values.
                            setEditedName(conversation?.name || "");
                            setEditedDescription(conversation?.description || "");
                            setEditedSlug(conversation?.slug || "");
                            setSlugCheckState("idle");
                            setSlugError(null);
                            setIsEditDrawerOpen(true);
                          },
                        },
                      ]
                    : []),
                ]}
              />
            </View>
          </ProfileCoverHero>

          <View style={styles.body}>
            {/* Soft-lock notice, under the hero: only for an admin/owner whose tier doesn't
                allow management on this over-limit group. */}
            {isManagementSoftLocked && (
              <MotionPressable
                onPress={() => setUpgradeReason("group-management")}
                accessibilityRole="button"
                style={[
                  styles.softLockCard,
                  { borderColor: "#F59E0B66", backgroundColor: "#F59E0B1F" },
                ]}
              >
                <View style={[styles.settingsIconTile, { backgroundColor: "#F59E0B33" }]}>
                  <IconSymbol name="lock.fill" size={16} color="#F59E0B" />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={[styles.softLockTitle, { color: theme.colors.text }]}>
                    Group management locked
                  </Text>
                  <Text style={[styles.softLockBody, { color: theme.colors.textSecondary }]}>
                    Upgrade to manage members, avatar, name, and rooms. You can still chat or
                    delete.
                  </Text>
                </View>
                <View style={[styles.softLockCta, { backgroundColor: "#F59E0B" }]}>
                  <Text style={styles.softLockCtaText}>Upgrade</Text>
                </View>
              </MotionPressable>
            )}

            {/* ===== Admin inbox — incoming join requests + pending invites, admins
                only, with something to review. ===== */}
            {canEdit && (joinRequestsForThisGroup.length > 0 || pendingUsers.length > 0) && (
              <View style={styles.aboveTabsSection}>
                {joinRequestsForThisGroup.length > 0 && (
                  <IncomingJoinRequestsSection
                    requests={joinRequestsForThisGroup}
                    busyUserId={joinRequestBusyUserId}
                    onApprove={handleApproveJoinRequest}
                    onReject={handleRejectJoinRequest}
                    onBan={(requesterUserId, requesterName) =>
                      setBanTarget({
                        userId: requesterUserId,
                        name: requesterName,
                        isMember: false,
                      })
                    }
                    theme={theme}
                  />
                )}
                {pendingUsers.length > 0 && (
                  <PendingInvitationsSection
                    pendingUsers={pendingUsers}
                    cancellingUserId={cancellingUserId}
                    onCancelInvitation={handleCancelInvitation}
                    theme={theme}
                  />
                )}
              </View>
            )}

            {/* Who is in this group, attested by the members rather than by
                the gateway. A finding is an alarm, so it sits above the tabs, never
                behind one. Renders nothing outside the v2 build. */}
            <View style={styles.aboveTabsSection}>
              <GroupSafetySection
                view={membership}
                canManage={isAdmin}
                ownerUserId={groupOwnerId(conversation)}
                // A member's name, never their username: inside a profile blob it is a
                // claim until verified, and a
                // member whose profile is not held reads as its named state.
                resolveName={userId =>
                  peerDisplayName(
                    participants.find(p => p.user_id === userId),
                    true,
                  )
                }
                onRemove={userId =>
                  handleRemoveMember(
                    userId,
                    peerDisplayName(
                      participants.find(p => p.user_id === userId),
                      true,
                    ),
                  )
                }
              />
            </View>
          </View>

          {/* ===== Tabs, as the friend's: Media and Files of the group's
              chat, then Members (in place of the friend's Groups; a hidden member list may hide it)
              and Rooms. ===== */}
          <View style={styles.tabsTop} />
          <FriendSharedTabs
            conversationId={conversationId}
            myUserId={userId ?? null}
            extraTabs={groupTabs}
            accessibilityLabel={`About ${groupName}`}
            testID="group-profile-tabs"
          />

          <View style={styles.body}>
            {/* ===== Report a PUBLIC group to AnChat. Not offered to its owner or
                admins: they run the group. ===== */}
            {isPublic && !isAdmin && conversation?.conversation_id && (
              <View style={styles.v2Section}>
                <MotionPressable
                  onPress={() =>
                    router.push(
                      reportHref({
                        kind: "group",
                        id: conversation.conversation_id ?? "",
                      }) as never,
                    )
                  }
                  accessibilityRole="button"
                  style={styles.deleteCard}
                  testID="report-group"
                >
                  <IconSymbol name="exclamationmark.triangle" size={16} color="#FF3B30" />
                  <Text style={styles.deleteCardText}>Report</Text>
                </MotionPressable>
              </View>
            )}

            {/* ===== Leave/Delete, last. ===== */}
            <View style={styles.v2Section}>
              <MotionPressable
                onPress={handleLeaveGroup}
                haptic="warning"
                accessibilityRole="button"
                style={styles.deleteCard}
              >
                <IconSymbol name="rectangle.portrait.and.arrow.right" size={16} color="#FF3B30" />
                <Text style={styles.deleteCardText}>
                  {isOwner && adminCandidates.length === 0
                    ? "Leave and Delete Group"
                    : "Leave Group"}
                </Text>
              </MotionPressable>
            </View>
          </View>
        </Animated.ScrollView>

        {/* User Search Modal */}
        <UserSearchModal
          visible={userSearchVisible}
          onClose={() => setUserSearchVisible(false)}
          onSelectUsers={handleAddMembers}
          excludeUserIds={excludeUserIds}
          restrictToUserIds={addableUserIds}
          candidatesLoading={!blocksRead && !blocksError}
          // A read that failed is said, with a retry, not a spinner for ever.
          candidatesError={blocksError ? { onRetry: retryBlocks } : null}
          title="Add to Group"
          actionButtonText="Add to Group"
          friendsOnly={true}
        />

        {/* Avatar Preview Modal */}
        <AvatarViewer
          visible={showAvatarViewer}
          onClose={() => setShowAvatarViewer(false)}
          uri={
            avatarPreviewUri ||
            (conversation.avatar_url &&
            !isLoadingPreview &&
            !conversation.avatar_url.startsWith("Qm") &&
            !conversation.avatar_url.startsWith("ba")
              ? conversation.avatar_url
              : undefined)
          }
          isLoading={isLoadingPreview}
        />

        {/* Member Management Modal */}
        <MemberManagementModal
          member={managingMember}
          conversationId={conversationId}
          memberRole={
            managingMember?.user_id ? participantRoles.get(managingMember.user_id) : undefined
          }
          isLoading={isManageMemberLoading}
          canChangeRoles={canChangeMemberRoles(conversation, userId)}
          onClose={() => setManagingMember(null)}
          onPromoteToAdmin={handlePromoteToAdmin}
          onDemoteToMember={handleDemoteToMember}
          onRemoveMember={
            managingMember?.user_id &&
            canRemoveMember(
              conversation,
              { userId: userId || "", role: currentUserRole ?? null },
              {
                userId: managingMember.user_id,
                role: participantRoles.get(managingMember.user_id) ?? null,
              },
            )
              ? handleRemoveMember
              : undefined
          }
          onBanMember={
            managingMember?.user_id &&
            canBanMember(
              conversation,
              { userId: userId || "", role: currentUserRole ?? null },
              {
                userId: managingMember.user_id,
                role: participantRoles.get(managingMember.user_id) ?? null,
              },
            )
              ? handleBanMember
              : undefined
          }
          theme={theme}
        />
        <BanFromGroupDialog
          target={banTarget}
          onCancel={() => setBanTarget(null)}
          onConfirm={handleConfirmBan}
          theme={theme}
        />

        <TransferOwnershipModal {...groupExit.transferModal} theme={theme} />

        {/* ===== Edit Group Drawer =====
            Single CTA replaces inline pencil overlays. All editable fields
            (avatar, name, description, handle, VIP-only join) live here so
            admins/owners have one predictable place to manage the group. */}
        {/* Inline absolute overlay — every Modal-based attempt (actions-sheet,
            hand-rolled bottom-sheet Modal, fullscreen Modal) suffered on
            Android: keyboard show/hide animations + adjustResize visibly
            move the modal contents in a way the user perceives as the
            modal "closing and reopening". Rendering the form as a sibling
            View (absolute, fills the screen) eliminates the Modal lifecycle
            entirely — Android resizes the activity, our overlay resizes
            with it, and the inner ScrollView handles overflow. No window
            transitions, no animations, no flicker. */}
        {isEditDrawerOpen && (
          <View
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              // Fully opaque: at 98% the group screen still ghosted through
              // behind the form, which read as a rendering glitch rather than
              // a deliberate translucency.
              backgroundColor: "rgb(20, 20, 22)",
              paddingTop: insets.top,
              zIndex: 1000,
              elevation: 1000,
            }}
          >
            {/* Header — Cancel on top-LEFT (away from where users tend
                  to tap during scroll/typing) and the title in the middle.
                  Top-right is intentionally empty so users can't accidentally
                  close the drawer while reaching for the input area. */}
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                paddingHorizontal: 16,
                paddingTop: 14,
                paddingBottom: 8,
              }}
            >
              <Pressable
                onPress={() => {
                  Keyboard.dismiss();
                  setIsEditDrawerOpen(false);
                }}
                hitSlop={8}
                style={{ paddingVertical: 6, paddingRight: 12, minWidth: 60 }}
              >
                <Text style={{ color: theme.colors.primary, fontSize: 16, fontWeight: "500" }}>
                  Cancel
                </Text>
              </Pressable>
              <Text
                style={{
                  flex: 1,
                  textAlign: "center",
                  color: theme.colors.text,
                  fontSize: 17,
                  fontWeight: "600",
                }}
              >
                Edit group
              </Text>
              <View style={{ width: 60 }} />
            </View>
            <KeyboardAvoidingView
              style={{ flex: 1 }}
              behavior={Platform.OS === "ios" ? "padding" : "height"}
              keyboardVerticalOffset={0}
            >
              <ScrollView
                style={{ flex: 1 }}
                contentContainerStyle={{
                  paddingHorizontal: 16,
                  paddingTop: 4,
                  paddingBottom: 40 + insets.bottom + 20,
                  gap: 18,
                  flexGrow: 1,
                }}
                showsVerticalScrollIndicator
                keyboardShouldPersistTaps="handled"
                nestedScrollEnabled
              >
                {/* Avatar control — bypasses handleChangeAvatar's intermediate
                Alert (which would create a modal-on-modal race against the
                drawer and visually flash it). Tap directly opens the image
                picker; remove is a separate text link below. */}
                <View style={{ alignItems: "center", gap: 10 }}>
                  <TouchableOpacity
                    onPress={() => {
                      if (!isUpdatingAvatar) pickImage();
                    }}
                    activeOpacity={0.85}
                    style={[
                      styles.avatarRing,
                      {
                        width: 100,
                        height: 100,
                        borderRadius: 50,
                        borderWidth: 0,
                        padding: 0,
                        shadowColor: "transparent",
                        shadowOpacity: 0,
                        elevation: 0,
                      },
                    ]}
                  >
                    {isUpdatingAvatar ? (
                      <View
                        style={{
                          width: 92,
                          height: 92,
                          borderRadius: 46,
                          justifyContent: "center",
                          alignItems: "center",
                        }}
                      >
                        <Spinner size={20} tone="brand" />
                      </View>
                    ) : (
                      <UserAvatar
                        avatarUrl={conversation.avatar_url}
                        size={92}
                        variant="rounded"
                        displayName={groupName}
                        userId={userId || undefined}
                        isGroupAvatar
                      />
                    )}
                  </TouchableOpacity>
                  <TouchableOpacity
                    onPress={pickImage}
                    disabled={isUpdatingAvatar}
                    activeOpacity={0.7}
                    style={{
                      paddingHorizontal: 14,
                      paddingVertical: 8,
                      borderRadius: 999,
                      borderWidth: 1,
                      borderColor: theme.colors.primary,
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 13,
                        fontWeight: "600",
                        color: theme.colors.primary,
                      }}
                    >
                      Change photo
                    </Text>
                  </TouchableOpacity>
                  {!!conversation?.avatar_url && (
                    <TouchableOpacity
                      onPress={handleRemoveAvatar}
                      disabled={isUpdatingAvatar}
                      hitSlop={6}
                    >
                      <Text
                        style={{
                          fontSize: 12,
                          fontWeight: "500",
                          color: "#FF3B30",
                        }}
                      >
                        Remove photo
                      </Text>
                    </TouchableOpacity>
                  )}
                </View>

                {/* Name */}
                <View style={{ gap: 6 }}>
                  <Text
                    style={[
                      styles.v2SectionTitle,
                      { color: theme.colors.textSecondary, paddingLeft: 0 },
                    ]}
                  >
                    Group name
                  </Text>
                  <PrivateTextInput
                    style={[
                      styles.nameInput,
                      {
                        color: theme.colors.text,
                        borderColor: theme.colors.border,
                      },
                    ]}
                    value={editedName}
                    onChangeText={setEditedName}
                    placeholder="Group name"
                    placeholderTextColor={theme.colors.textSecondary}
                    maxLength={50}
                  />
                </View>

                {/* Description */}
                <View style={{ gap: 6 }}>
                  <Text
                    style={[
                      styles.v2SectionTitle,
                      { color: theme.colors.textSecondary, paddingLeft: 0 },
                    ]}
                  >
                    Description
                  </Text>
                  <PrivateTextInput
                    style={[
                      styles.nameInput,
                      {
                        color: theme.colors.text,
                        borderColor: theme.colors.border,
                        minHeight: 80,
                        paddingTop: 14,
                        textAlignVertical: "top",
                      },
                    ]}
                    value={editedDescription}
                    onChangeText={setEditedDescription}
                    placeholder="Add a description…"
                    placeholderTextColor={theme.colors.textSecondary}
                    multiline
                    maxLength={100}
                  />
                </View>

                {/* Handle / slug — public groups only */}
                {!!conversation?.is_public && !!conversation?.slug && (
                  <View style={{ gap: 6 }}>
                    <Text
                      style={[
                        styles.v2SectionTitle,
                        { color: theme.colors.textSecondary, paddingLeft: 0 },
                      ]}
                    >
                      Handle
                    </Text>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                      <Text style={{ color: theme.colors.textSecondary, fontSize: 16 }}>@</Text>
                      <PrivateTextInput
                        style={[
                          styles.nameInput,
                          {
                            flex: 1,
                            color: theme.colors.text,
                            borderColor:
                              slugCheckState === "taken" ||
                              slugCheckState === "invalid" ||
                              slugCheckState === "failed"
                                ? "#EF4444"
                                : theme.colors.border,
                          },
                        ]}
                        value={editedSlug}
                        onChangeText={text => {
                          setEditedSlug(text.toLowerCase().replace(/[^a-z0-9-]/g, ""));
                        }}
                        placeholder="my-group-handle"
                        placeholderTextColor={theme.colors.textSecondary}
                        autoCapitalize="none"
                        noSuggestions
                        maxLength={30}
                        editable={!isSavingSlug}
                      />
                      {slugCheckState === "checking" && <Spinner size={20} tone="brand" />}
                      {slugCheckState === "available" && (
                        <Text style={{ color: "#10B981", fontSize: 16 }}>✓</Text>
                      )}
                      {(slugCheckState === "taken" ||
                        slugCheckState === "invalid" ||
                        slugCheckState === "failed") && (
                        <Text style={{ color: "#EF4444", fontSize: 16 }}>✗</Text>
                      )}
                    </View>
                    {slugError && (
                      <Text style={{ color: "#EF4444", fontSize: 12 }}>{slugError}</Text>
                    )}
                    {slugChanged && (
                      <Text style={{ color: theme.colors.textSecondary, fontSize: 11 }}>
                        Old share links will stop working once you save.
                      </Text>
                    )}
                  </View>
                )}

                {/* Who can join — public group owner. Mirrors the create-group
                    tier selector (same texts + style, shared JOIN_PRESET_HELP). */}
                {!!conversation?.is_public && isOwner && (
                  <View style={{ gap: 8 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      <Text
                        style={{
                          fontSize: 12,
                          fontWeight: "700",
                          letterSpacing: 0.5,
                          color: theme.colors.textSecondary,
                        }}
                      >
                        WHO CAN JOIN
                      </Text>
                      <Pressable
                        onPress={() =>
                          showAlert(
                            "Who can join",
                            "Restrict who may request to join this public group by subscription tier. Joins are hierarchical — a higher tier is always admitted to a lower-tier group. Existing members are unaffected.",
                          )
                        }
                        hitSlop={6}
                      >
                        <IconSymbol
                          name="info.circle"
                          size={13}
                          color={theme.colors.textSecondary}
                        />
                      </Pressable>
                    </View>
                    <View style={{ flexDirection: "row", gap: 8 }}>
                      {(
                        [
                          { p: "OPEN" as JoinPreset, label: "Open", color: theme.colors.primary },
                          {
                            p: "PREMIUM_PLUS" as JoinPreset,
                            label: "Premium+",
                            color: TIER_COLORS.PREMIUM || theme.colors.primary,
                          },
                          {
                            p: "VIP_ONLY" as JoinPreset,
                            label: "VIP-only",
                            color: TIER_COLORS.VIP || theme.colors.primary,
                          },
                        ] as const
                      ).map(opt => {
                        const current = joinTiersToPreset(
                          optimisticJoinTiers ?? conversation?.join_allowed_tiers ?? "",
                        );
                        const selected = current === opt.p;
                        // VIP-only is a VIP's to set.
                        // Judged on a change: a group already VIP-only stays
                        // selectable for the admin who did not set it.
                        // Not known yet is not Free: no lock and no upgrade
                        // offer to someone who may well be VIP.
                        const allowed =
                          selected || !viewerTierKnown || canSetJoinPreset(viewerTier, opt.p);
                        return (
                          <TouchableOpacity
                            key={opt.p}
                            disabled={!viewerTierKnown}
                            onPress={async () => {
                              if (viewerTier === "FREE") {
                                setUpgradeReason("group-management");
                                return;
                              }
                              if (!allowed) {
                                setUpgradeReason("vip-only-group");
                                return;
                              }
                              const tiers = joinPresetToTiers(opt.p);
                              setOptimisticJoinTiers(tiers);
                              try {
                                await updateConversation({ join_allowed_tiers: tiers });
                              } catch (err) {
                                setOptimisticJoinTiers(null);
                                const code = (err as Error & { code?: string })?.code;
                                if (code === "TIER_GATE_GROUP_MANAGEMENT") {
                                  setUpgradeReason("group-management");
                                  return;
                                }
                                showAlert("Error", "Failed to update join access");
                              }
                            }}
                            style={{
                              flex: 1,
                              alignItems: "center",
                              paddingVertical: 8,
                              borderRadius: 10,
                              borderWidth: 1,
                              borderColor: selected ? opt.color : theme.colors.border,
                              backgroundColor: selected ? `${opt.color}22` : "transparent",
                              opacity: allowed ? 1 : 0.5,
                              flexDirection: "row",
                              justifyContent: "center",
                              gap: 4,
                            }}
                          >
                            {!allowed && (
                              <IconSymbol
                                name="lock.fill"
                                size={11}
                                color={theme.colors.textSecondary}
                              />
                            )}
                            <Text
                              style={{
                                fontSize: 12,
                                fontWeight: "700",
                                color: selected ? opt.color : theme.colors.textSecondary,
                              }}
                            >
                              {opt.label}
                            </Text>
                          </TouchableOpacity>
                        );
                      })}
                    </View>
                    <Text style={{ fontSize: 12, color: theme.colors.textSecondary, marginTop: 2 }}>
                      {
                        JOIN_PRESET_HELP[
                          joinTiersToPreset(
                            optimisticJoinTiers ?? conversation?.join_allowed_tiers ?? "",
                          )
                        ]
                      }
                    </Text>
                  </View>
                )}

                {/* Chat background — admins pick one background the whole group
                    sees. Same card shape as Screenshot Block below,
                    including the info affordance. Renders nothing for non-admins. */}
                <ChatBackgroundRow
                  conversationId={conversationId}
                  scope="GROUP"
                  tier={viewerTier}
                  groupBackgroundId={conversation?.background_id ?? null}
                  canManageGroup={isAdmin}
                  updateConversation={updateConversation}
                  renderTrigger={({ open, valueLabel }) => (
                    <TouchableOpacity
                      activeOpacity={0.85}
                      onPress={open}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 12,
                        paddingVertical: 12,
                        paddingHorizontal: 14,
                        borderRadius: 12,
                        borderWidth: 1,
                        borderColor: theme.colors.border,
                      }}
                    >
                      <View
                        style={[
                          styles.settingsIconTile,
                          { backgroundColor: `${theme.colors.primary}22` },
                        ]}
                      >
                        <IconSymbol name="photo" size={16} color={theme.colors.primary} />
                      </View>
                      <View style={{ flex: 1 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                          <Text
                            style={[styles.settingsRowText, { flex: 0, color: theme.colors.text }]}
                          >
                            Chat Background
                          </Text>
                          <TouchableOpacity
                            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                            onPress={() =>
                              showAlert(
                                "Chat Background",
                                "Pick a background for this group. Every member sees the one you choose. Only owners and admins can change it.",
                              )
                            }
                          >
                            <IconSymbol
                              name="info.circle"
                              size={13}
                              color={theme.colors.textSecondary}
                            />
                          </TouchableOpacity>
                        </View>
                        <Text
                          style={[styles.settingsRowSubtext, { color: theme.colors.textSecondary }]}
                        >
                          Everyone in the group sees it
                        </Text>
                      </View>
                      <Text style={{ fontSize: 13, color: theme.colors.textSecondary }}>
                        {valueLabel}
                      </Text>
                      <IconSymbol
                        name="chevron.right"
                        size={14}
                        color={theme.colors.textSecondary}
                      />
                    </TouchableOpacity>
                  )}
                />

                {/* Screenshot Block — admins of any group (public or private). */}
                {groupScreenshotProtection.canManage && (
                  <TouchableOpacity
                    activeOpacity={0.85}
                    onPress={() => {
                      showAlert(
                        "Screenshot Block",
                        "Applies to the entire group chat. When enabled, every member's device blocks screenshots and screen recordings while this group is open — including yours.\n\nOnly the group owner and admins can change this setting.",
                      );
                    }}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 12,
                      paddingVertical: 12,
                      paddingHorizontal: 14,
                      borderRadius: 12,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                    }}
                  >
                    <View
                      style={[
                        styles.settingsIconTile,
                        { backgroundColor: `${theme.colors.primary}22` },
                      ]}
                    >
                      <IconSymbol
                        name="camera.metering.none"
                        size={16}
                        color={theme.colors.primary}
                      />
                    </View>
                    <View style={{ flex: 1 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                        <Text
                          style={[styles.settingsRowText, { flex: 0, color: theme.colors.text }]}
                        >
                          Screenshot Block
                        </Text>
                        <IconSymbol
                          name="info.circle"
                          size={13}
                          color={theme.colors.textSecondary}
                        />
                      </View>
                      <Text
                        style={[styles.settingsRowSubtext, { color: theme.colors.textSecondary }]}
                      >
                        Blocks screenshots for the whole group
                      </Text>
                    </View>
                    <Switch
                      value={optimisticScreenshotProtection ?? groupScreenshotProtection.enabled}
                      onValueChange={async next => {
                        setOptimisticScreenshotProtection(next);
                        try {
                          await groupScreenshotProtection.setEnabled(next);
                        } catch (err) {
                          setOptimisticScreenshotProtection(null);
                          const code = (err as Error & { code?: string })?.code;
                          if (code === "TIER_GATE_GROUP_MANAGEMENT") {
                            setUpgradeReason("group-management");
                            return;
                          }
                          const msg = (err as Error)?.message || "";
                          if (/no such column|no such table/i.test(msg)) {
                            showAlert(
                              "Migration required",
                              "This group needs the latest schema. Reopen the app to run pending migrations.",
                            );
                            return;
                          }
                          showAlert("Error", "Failed to update screenshot protection");
                        }
                      }}
                      trackColor={{
                        false: Platform.OS === "android" ? "#555" : theme.colors.border,
                        true: theme.colors.primary,
                      }}
                      thumbColor={
                        Platform.OS === "android"
                          ? (optimisticScreenshotProtection ?? groupScreenshotProtection.enabled)
                            ? "#FFFFFF"
                            : "#CCCCCC"
                          : undefined
                      }
                      ios_backgroundColor={theme.colors.border}
                    />
                  </TouchableOpacity>
                )}

                {/* Hide member list — admins of any group. When ON,
                    non-admin members don't see the member list in group info. */}
                {groupHiddenMembers.canManage && (
                  <TouchableOpacity
                    activeOpacity={0.85}
                    onPress={() => {
                      showAlert(
                        "Hide Member List",
                        "When enabled, members who are not the owner or an admin won't see the list of members in group info. The chat header still shows the member count.\n\nOnly the group owner and admins can change this setting.",
                      );
                    }}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 12,
                      paddingVertical: 12,
                      paddingHorizontal: 14,
                      borderRadius: 12,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                    }}
                  >
                    <View
                      style={[
                        styles.settingsIconTile,
                        { backgroundColor: `${theme.colors.primary}22` },
                      ]}
                    >
                      <IconSymbol name="person.2.slash" size={16} color={theme.colors.primary} />
                    </View>
                    <View style={{ flex: 1 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                        <Text
                          style={[styles.settingsRowText, { flex: 0, color: theme.colors.text }]}
                        >
                          Hide Member List
                        </Text>
                        <IconSymbol
                          name="info.circle"
                          size={13}
                          color={theme.colors.textSecondary}
                        />
                      </View>
                      <Text
                        style={[styles.settingsRowSubtext, { color: theme.colors.textSecondary }]}
                      >
                        Only admins see who is in the group
                      </Text>
                    </View>
                    <Switch
                      value={optimisticHiddenMembers ?? groupHiddenMembers.hidden}
                      onValueChange={async next => {
                        setOptimisticHiddenMembers(next);
                        try {
                          await groupHiddenMembers.setHidden(next);
                        } catch (err) {
                          setOptimisticHiddenMembers(null);
                          const code = (err as Error & { code?: string })?.code;
                          if (code === "TIER_GATE_GROUP_MANAGEMENT") {
                            setUpgradeReason("group-management");
                            return;
                          }
                          const msg = (err as Error)?.message || "";
                          if (/no such column|no such table/i.test(msg)) {
                            showAlert(
                              "Migration required",
                              "This group needs the latest schema. Reopen the app to run pending migrations.",
                            );
                            return;
                          }
                          showAlert("Error", "Failed to update member list visibility");
                        }
                      }}
                      trackColor={{
                        false: Platform.OS === "android" ? "#555" : theme.colors.border,
                        true: theme.colors.primary,
                      }}
                      thumbColor={
                        Platform.OS === "android"
                          ? (optimisticHiddenMembers ?? groupHiddenMembers.hidden)
                            ? "#FFFFFF"
                            : "#CCCCCC"
                          : undefined
                      }
                      ios_backgroundColor={theme.colors.border}
                    />
                  </TouchableOpacity>
                )}

                {/* Done button — explicitly saves name, description and handle, then closes.
                We avoid `onBlur`-driven saves because Android dismisses the
                keyboard, fires onBlur, triggers updateConversation's optimistic
                state cascade, and the ActionSheet host re-renders mid-keyboard
                animation — which visually reads as the drawer closing and
                re-opening. Done-only saves are predictable on both platforms. */}
                <TouchableOpacity
                  onPress={async () => {
                    Keyboard.dismiss();
                    let close = true;
                    try {
                      const trimmedName = editedName.trim();
                      const trimmedDesc = editedDescription.trim();
                      if (trimmedName && trimmedName !== conversation?.name) {
                        await handleSaveName();
                      }
                      if (trimmedDesc !== (conversation?.description || "")) {
                        await handleSaveDescription();
                      }
                      // A handle that could not be saved keeps the drawer open
                      // with its reason under the field.
                      close = await saveSlugIfChanged();
                    } finally {
                      if (close) setIsEditDrawerOpen(false);
                    }
                  }}
                  activeOpacity={0.85}
                  style={{
                    marginTop: 8,
                    paddingVertical: 14,
                    borderRadius: 12,
                    alignItems: "center",
                    backgroundColor: theme.colors.primary,
                  }}
                >
                  <Text style={{ color: "#000", fontSize: 16, fontWeight: "700" }}>Done</Text>
                </TouchableOpacity>
              </ScrollView>
            </KeyboardAvoidingView>
          </View>
        )}

        {/* "See all N": every member on a full-screen page of its own, over this screen, so the
            manage and add sheets below (this screen's) open over it. */}
        {isPrivateGroup !== null ? (
          <ChatProtectionSheet
            visible={protectionOpen}
            kind={isPrivateGroup ? "private-group" : "public-group"}
            onClose={() => setProtectionOpen(false)}
          />
        ) : null}

        {allMembersOpen && membersVisible && (
          <AllMembersPage
            members={participants}
            currentUserId={userId}
            participantRoles={participantRoles}
            ownerUserId={groupOwnerId(conversation)}
            canEdit={canEdit}
            onAddMember={openAddMember}
            onManageMember={setManagingMember}
            onMemberPress={openMemberProfile}
            onClose={() => setAllMembersOpen(false)}
            footer={bannedSection}
            background={theme.colors.background}
            theme={theme}
          />
        )}

        {/* "See all N" of the Rooms tab: the same kind of page, the hook's own sheets over it. */}
        {roomsTab.page}

        {/* The bar, as the friend profile's: the back button over the cover in
            the phone's own style, and the title panel (the small rounded-square avatar and
            the name) coming in as the hero's avatar passes under it. No black shadow. */}
        <InnerGlassHeader
          title="Group"
          overCover
          coverTitle={
            <ProfileTitlePanel
              avatar={groupAvatar(TITLE_AVATAR_SIZE)}
              avatarRadius={GROUP_AVATAR_RADIUS}
              name={groupName}
              scrollY={scroll.scrollY}
              from={titleAvatarScroll.from}
              to={titleAvatarScroll.to}
            />
          }
          onBackPress={() => (router.canGoBack() ? router.back() : router.replace("/(tabs)"))}
        />

        <Toast toast={toast} belowHeader={barBottom - insets.top + 8} />

        <UpgradeRequiredModal
          visible={upgradeReason !== null}
          reason={upgradeReason ?? "group-management"}
          currentTier={viewerTier}
          onClose={() => setUpgradeReason(null)}
        />
      </View>
    </View>
  );
}
