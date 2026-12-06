/**
 * Create Group Modal Component
 * Modal for creating a new group with name and optional avatar
 */

import type { User } from "@/db/types";
import { useTheme } from "@/ui/theme";
import { UserAvatar } from "@/ui";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { useConversationsContext } from "@/contexts/ConversationsContext";
import { getAttachmentManager } from "@/data/attachments/AttachmentManager";
import { useAuthUser } from "@/shared/hooks";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { slugCheckOutcome, slugify, validateSlug } from "@/shared/slug";
import { useFriends } from "@/presentation/hooks/useFriends";
import { useBlockedUsersContext } from "@/contexts/BlockedUsersContext";
import { createGroupCandidates } from "@/shared/createGroupCandidates";
import {
  GROUP_MEMBER_LIMIT,
  TIER_COLORS,
  canAddGroupMember,
  canCreatePublicGroup,
  canSetJoinPreset,
  joinPresetToTiers,
  JOIN_PRESET_HELP,
  subscriptionService,
  useTierRefreshTick,
  type JoinPreset,
  type Tier,
} from "@/features/subscription";
import {
  UpgradeRequiredModal,
  type UpgradeReason,
} from "@/features/subscription/components/UpgradeRequiredModal";
import { useSafeImagePicker } from "@/shared/hooks/useSafeImagePicker";
import { downscaleAvatar } from "@/shared/avatar/downscaleAvatar";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { useAfterModalDismiss } from "@/shared/hooks/useAfterModalDismiss";
import React, { useState, useCallback, useMemo, useEffect, useRef } from "react";
import {
  Image,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  Switch,
  Text,
  TouchableOpacity,
  View,
} from "react-native";
import { Spinner } from "@/ui/motion";
import { PrivateTextInput } from "@/ui/PrivateTextInput";
import { GROUP_TYPE_CHOICE_COPY } from "@/shared/chatProtectionCopy";
import { LockAwareModal } from "@/ui/LockAwareModal";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { showAlert } from "@/shared/alert";
import { logger } from "@/infrastructure/logger";
import {
  formatUserError,
  groupAtMaxMembers,
  humanizePrivateGroupError,
  slugCheckFailureNote,
} from "@/shared/errorMessages";
import {
  PRIVATE_GROUP_MAX_MEMBERS,
  PUBLIC_GROUP_MAX_MEMBERS,
} from "@/features/subscription/constants";
import { createStyles } from "./CreateGroupModal.styles";

interface CreateGroupModalProps {
  visible: boolean;
  onClose: () => void;
  /** Pre-selected members. Optional — groups can be created with no members
   *  and have members added later from the group profile. */
  selectedUsers?: User[];
  onGroupCreated?: (conversationId: string) => void;
}

// JOIN_PRESET_HELP now lives in @/features/subscription (shared with the
// edit-group selector) — single source for the "who can join" help lines.

export function CreateGroupModal({
  visible,
  onClose,
  selectedUsers = [],
  onGroupCreated,
}: CreateGroupModalProps) {
  // "View plans" opens the Plans screen once this modal has finished closing.
  const afterDismiss = useAfterModalDismiss();
  // Suppress the biometric auto-lock while the picker backgrounds the app.
  const { launchImageLibraryAsync } = useSafeImagePicker();
  const { theme } = useTheme();
  const { userId } = useAuthUser();
  const router = useGuardedRouter();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const insets = useSafeAreaInsets();

  const { createConversation, refresh } = useConversationsContext();

  // State
  const [groupName, setGroupName] = useState("");
  const [groupDescription, setGroupDescription] = useState("");
  const [selectedImageUri, setSelectedImageUri] = useState<string | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  const [creationStep, setCreationStep] = useState<"idle" | "creating" | "uploading">("idle");

  // 2-step wizard: first set group details, then invite members
  const [step, setStep] = useState<"details" | "members">("details");

  // Members can be added at create time (and more later from the group profile)
  const [members, setMembers] = useState<User[]>(selectedUsers);
  const [memberSearchQuery, setMemberSearchQuery] = useState("");

  // Friends list (for the inline picker in step 2).
  // Memoize the exclude array — useFriends has it in its dep chain and would
  // re-fetch on every render otherwise (infinite loop).
  const friendsExcludeIds = useMemo(() => (userId ? [userId] : []), [userId]);
  const { friends, loading: isLoadingFriends } = useFriends({
    userId: userId || "",
    excludeUserIds: friendsExcludeIds,
  });

  // The new-group candidate list (createGroupCandidates): this
  // device's friends minus the blocks it holds either way, read locally and
  // offline as online. The members chosen are the group's first admission: one
  // who can't be invited refuses that admission, never the group, and the
  // creator is told (useOutboxFailureHandler).
  const {
    blockedUsers,
    blockedByUsers,
    read: blocksRead,
    error: blocksError,
    retry: retryBlocks,
  } = useBlockedUsersContext();
  // Nobody offered until the blocks are read: the loading state shows instead.
  const invitableFriends = useMemo(
    () => (blocksRead ? createGroupCandidates(friends, { blockedUsers, blockedByUsers }) : []),
    [friends, blockedUsers, blockedByUsers, blocksRead],
  );
  // The @handle of a candidate is drawn only once the server confirmed it.
  useVerifiedHandles(invitableFriends);

  // Filter friends by search query
  const filteredFriends = useMemo(() => {
    if (!memberSearchQuery.trim()) return invitableFriends;
    const q = memberSearchQuery.trim().toLowerCase();
    return invitableFriends.filter(
      f =>
        (f.username || "").toLowerCase().includes(q) ||
        (f.display_name || "").toLowerCase().includes(q),
    );
  }, [invitableFriends, memberSearchQuery]);

  const memberIds = useMemo(
    () => new Set(members.map(m => m.user_id).filter((id): id is string => !!id)),
    [members],
  );

  // Public group state
  // Note: public groups *always* publish name + description + avatar to the
  // public preview — opting out would mean the group can't actually be found,
  // which defeats the purpose. So there's no toggle here.
  const [isPublic, setIsPublic] = useState(false);
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [slugCheckState, setSlugCheckState] = useState<
    "idle" | "checking" | "available" | "taken" | "invalid" | "failed"
  >("idle");
  const [slugError, setSlugError] = useState<string | null>(null);
  const slugCheckTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Tier-based gating state
  const [creatorTier, setCreatorTier] = useState<Tier>("FREE");
  const [friendTiers, setFriendTiers] = useState<Map<string, Tier>>(new Map());
  // The server announces a change of a friend's tier.
  const friendTierRefresh = useTierRefreshTick(friends.map(f => f.user_id));
  // Join allowlist preset for public groups: Open (anyone) / Premium+ (Premium
  // AND VIP) / VIP-only. Hierarchical — a higher tier inherits lower-tier access.
  const [joinPreset, setJoinPreset] = useState<JoinPreset>("OPEN");
  const [upgradeReason, setUpgradeReason] = useState<UpgradeReason | null>(null);

  const toggleMember = useCallback(
    (user: User) => {
      const exists = members.some(m => m.user_id === user.user_id);
      if (exists) {
        setMembers(prev => prev.filter(m => m.user_id !== user.user_id));
        return;
      }

      // NO cross-tier gate here: the picker lists only ACCEPTED
      // friends (useFriends), and canSendContactRequestTo gates INITIATING
      // new contact — adding an existing friend to a group is not initiation.
      // The server (participant-add) agrees: it enforces only the member cap.

      // Member cap — total members (incl. creator) after add must fit limit.
      // Checked OUTSIDE the state updater: updaters must stay pure (React
      // renders them — same class as the render-phase-write fix).
      const totalAfterAdd = members.length + 1 /* new */ + 1; /* creator */
      if (!canAddGroupMember(creatorTier, totalAfterAdd)) {
        setUpgradeReason("member-cap");
        return;
      }
      // And the kind's own ceiling, which no plan lifts: a public
      // group's members, a private group's members and invitees together.
      const ceiling = isPublic ? PUBLIC_GROUP_MAX_MEMBERS : PRIVATE_GROUP_MAX_MEMBERS;
      if (totalAfterAdd > ceiling) {
        showAlert(
          "Group is full",
          formatUserError(groupAtMaxMembers(ceiling, isPublic ? "public" : "private")),
        );
        return;
      }

      setMembers(prev => (prev.some(m => m.user_id === user.user_id) ? prev : [...prev, user]));
    },
    [members, creatorTier, isPublic],
  );

  // Reset state when modal opens
  useEffect(() => {
    if (visible) {
      setStep("details");
      setMembers(selectedUsers);
      setMemberSearchQuery("");
      setGroupName("");
      setGroupDescription("");
      setSelectedImageUri(null);
      setIsCreating(false);
      setCreationStep("idle");
      setIsPublic(false);
      setSlug("");
      setSlugTouched(false);
      setSlugCheckState("idle");
      setSlugError(null);
      setJoinPreset("OPEN");
      setUpgradeReason(null);
    }
    // We intentionally don't include selectedUsers in deps — the parent passes
    // a new array reference on every render which would reset the modal state
    // every time. Initial population is enough.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  // Resolve creator's tier when modal opens — drives picker filtering, member
  // cap, and the VIP-only join-whitelist UI.
  useEffect(() => {
    if (!visible || !userId) return;
    let cancelled = false;
    subscriptionService
      .resolveTier(userId)
      .then(({ tier }) => {
        if (!cancelled) setCreatorTier(tier);
      })
      .catch(err => {
        console.warn("[CreateGroupModal] resolveTier failed:", err);
      });
    return () => {
      cancelled = true;
    };
  }, [visible, userId]);

  // Bulk-fetch tiers for the friends list — used only for the tier badge
  // color on each row (no reachability gate). Combines `users`
  // (for NFT tiers) with active-subscription rows.
  useEffect(() => {
    if (!visible || friends.length === 0) {
      setFriendTiers(new Map());
      return;
    }
    let cancelled = false;
    // Batched: ONE `user.tiers` call for the whole list. The old per-friend resolveTier storm
    // re-ran N awaits every time `friends` got a new reference — which is every
    // presence tick now that presence is near-realtime.
    subscriptionService
      .resolveTiersForUsers(friends)
      .then(tierMap => {
        if (!cancelled) setFriendTiers(tierMap);
      })
      .catch(err => {
        console.warn("[CreateGroupModal] friend tier resolve failed:", err);
      });
    return () => {
      cancelled = true;
    };
  }, [visible, friends, friendTierRefresh]);

  // Auto-suggest slug from group name when the public toggle is turned on (only if user hasn't typed)
  useEffect(() => {
    if (isPublic && !slugTouched) {
      const suggestion = slugify(groupName);
      if (suggestion) {
        setSlug(suggestion);
      }
    }
  }, [isPublic, groupName, slugTouched]);

  /**
   * Asks the server whether `target` may be this group's link, and shows the answer. A check
   * that failed says what failed (`slugCheckFailureNote`: a suspension apart from a failure
   * worth retrying), never leaves the field silent; Create asks again on a failed one.
   */
  const runSlugCheck = useCallback(
    async (target: string): Promise<"available" | "taken" | "failed"> => {
      setSlugCheckState("checking");
      setSlugError(null);
      try {
        const result = await getLocalFirstInfra().rpc.invoke<
          { slug: string },
          { status: string; available: boolean }
        >("slug.check-availability", { slug: target });
        // A slug the operator holds and granted THIS account is created with
        // the group, its grant consumed by the creation.
        const outcome = slugCheckOutcome(result);
        if (outcome.ok) {
          setSlugCheckState("available");
          setSlugError(null);
          return "available";
        }
        setSlugCheckState("taken");
        setSlugError(outcome.error);
        return "taken";
      } catch (err) {
        logger.warn("group.slug_check_failed", {
          code: (err as { code?: unknown } | null)?.code ?? null,
        });
        setSlugCheckState("failed");
        setSlugError(slugCheckFailureNote(err));
        return "failed";
      }
    },
    [],
  );

  /**
   * Whether the public group's link lets the form go on: a check still running waits, a
   * failed one is asked again here (the "try again" of GRP-046), anything else refused says
   * its own reason under a title that names what it is.
   */
  const slugReady = useCallback(async (): Promise<boolean> => {
    if (slugCheckState === "checking") {
      showAlert("Please wait", "Checking slug availability...");
      return false;
    }
    let state: string = slugCheckState;
    if (state === "failed") state = await runSlugCheck(slug);
    if (state === "available") return true;
    if (state === "failed") {
      showAlert("Link not checked", slugError ?? "Couldn't check the link. Try again.");
      return false;
    }
    showAlert("Invalid slug", slugError || "Please choose a valid, available slug");
    return false;
  }, [slugCheckState, slugError, slug, runSlugCheck]);

  // Debounced slug validation + availability check
  useEffect(() => {
    if (slugCheckTimerRef.current) {
      clearTimeout(slugCheckTimerRef.current);
      slugCheckTimerRef.current = null;
    }

    if (!isPublic) {
      setSlugCheckState("idle");
      setSlugError(null);
      return;
    }

    if (!slug) {
      setSlugCheckState("idle");
      setSlugError(null);
      return;
    }

    const validationError = validateSlug(slug);
    if (validationError) {
      setSlugCheckState("invalid");
      setSlugError(validationError);
      return;
    }

    setSlugCheckState("checking");
    setSlugError(null);

    slugCheckTimerRef.current = setTimeout(() => void runSlugCheck(slug), 300);

    return () => {
      if (slugCheckTimerRef.current) {
        clearTimeout(slugCheckTimerRef.current);
        slugCheckTimerRef.current = null;
      }
    };
  }, [isPublic, slug, runSlugCheck]);

  const handleSlugChange = useCallback((text: string) => {
    setSlugTouched(true);
    // normalize as-you-type: lowercase, strip invalid chars
    const cleaned = text.toLowerCase().replace(/[^a-z0-9-]/g, "");
    setSlug(cleaned);
  }, []);

  // Handle image picker
  const handlePickImage = useCallback(async () => {
    try {
      // The system picker returns only the photo the user picks and needs no
      // library permission (as in useAttachmentPicker).
      const result = await launchImageLibraryAsync({
        mediaTypes: ["images"],
        allowsMultipleSelection: false,
        quality: 0.8,
        allowsEditing: true,
        aspect: [1, 1],
      });

      if (!result.canceled && result.assets && result.assets[0]) {
        setSelectedImageUri(await downscaleAvatar(result.assets[0]));
      }
    } catch (error) {
      console.error("[CreateGroupModal] Error picking image:", error);
      showAlert("Error", "Failed to pick image. Please try again.");
    }
  }, []);

  // Handle remove image
  const handleRemoveImage = useCallback(() => {
    setSelectedImageUri(null);
  }, []);

  // Handle create group
  const handleCreateGroup = useCallback(async () => {
    const trimmedName = groupName.trim();
    if (!trimmedName) {
      showAlert("Error", "Please enter a group name");
      return;
    }

    if (!userId) {
      showAlert("Error", "User not authenticated");
      return;
    }

    // Tier gate — Free users cannot create public groups, and are capped at 1 private group.
    {
      // canCreatePublicGroup is imported at module scope (also used in render).
      const { canCreatePrivateGroup } = await import("@/features/subscription");
      const { tier } = await subscriptionService.resolveTier(userId);
      if (isPublic && !canCreatePublicGroup(tier)) {
        setUpgradeReason("public-group");
        return;
      }
      if (isPublic && !canSetJoinPreset(tier, joinPreset)) {
        setUpgradeReason("vip-only-group");
        return;
      }
      if (!isPublic) {
        const { getLocalFirstInfra } = await import("@/infrastructure/CompositionRoot");
        const infra = getLocalFirstInfra();
        const rows = await infra.db.getAll<{ count: number }>(
          // `c.deleted_at IS NULL` matches the cp-side `left_at IS NULL`
          // gate elsewhere (without it, the FREE 1-private-
          // group quota counts tombstoned groups, locking the user out
          // forever after they delete and try to create another).
          `SELECT COUNT(*) AS count FROM conversations c
             INNER JOIN conversation_participants cp ON cp.conversation_id = c.conversation_id
             WHERE cp.user_id = ? AND cp.left_at IS NULL
               AND c.conversation_type = 'GROUP'
               AND c.created_by = ?
               AND COALESCE(c.is_public, 0) = 0
               AND c.deleted_at IS NULL`,
          [userId, userId],
        );
        const count = Number(rows[0]?.count || 0);
        if (!canCreatePrivateGroup(tier, count)) {
          showAlert(
            "Group limit reached",
            "Free users can create one private group. Upgrade to Premium for unlimited groups.",
          );
          return;
        }
      }
      // Member cap defense-in-depth (picker already enforces, but a stale state
      // or race could slip through).
      const totalMembers = members.length + 1; // creator
      if (!canAddGroupMember(tier, totalMembers)) {
        setUpgradeReason("member-cap");
        return;
      }
      // The kind may have changed after the members were chosen.
      const ceiling = isPublic ? PUBLIC_GROUP_MAX_MEMBERS : PRIVATE_GROUP_MAX_MEMBERS;
      if (totalMembers > ceiling) {
        showAlert(
          "Group is full",
          formatUserError(groupAtMaxMembers(ceiling, isPublic ? "public" : "private")),
        );
        return;
      }
    }

    // Validate public-group settings if enabled
    if (isPublic && !(await slugReady())) return;

    setIsCreating(true);
    setCreationStep("creating");

    try {
      const trimmedDescription = groupDescription.trim();

      // Step 1: Upload avatar FIRST (if selected) so its CID is baked into the
      // single atomic conversation.create-group write. Group avatars are
      // plaintext IPFS bytes — no conversation key, no per-file encryption key.
      // For public groups the same CID also mirrors to public_avatar_cid so the
      // discovery list resolves it without a member's view.
      //
      // Doing this BEFORE create (it used to run after, via a separate
      // conversation.update) is what fixes the lost avatar: the follow-up update
      // raced the create's `conversation.created` sync (avatar=null, higher
      // server_seq), which clobbered the avatar locally, and if the update then
      // hit NOT_FOUND / a tier gate the avatar never came back.
      let avatarCid: string | null = null;
      if (selectedImageUri) {
        setCreationStep("uploading");
        try {
          const attachmentManager = getAttachmentManager();
          const uploaded = await attachmentManager.uploadPublicImage({
            uri: selectedImageUri,
            filename: `group_avatar_${Date.now()}.jpg`,
          });
          if (uploaded.cid) {
            avatarCid = uploaded.cid;
            console.log("[CreateGroupModal] Avatar uploaded:", avatarCid);
          }
        } catch (uploadError) {
          console.error("[CreateGroupModal] Avatar upload failed:", uploadError);
          // Don't block group creation on a failed photo upload — create
          // without it; the user can add one later from group settings.
          showAlert(
            "Note",
            "Couldn't upload the photo, so the group will be created without it. You can add one later from group settings.",
          );
        }
      }

      // Step 2: Create the conversation with the avatar already attached.
      setCreationStep("creating");
      const conversation = await createConversation({
        type: "GROUP",
        name: trimmedName,
        description: trimmedDescription || undefined,
        created_by: userId,
        participantIds: [userId, ...members.map(u => u.user_id!).filter(Boolean)],
        is_public: isPublic ? 1 : 0,
        slug: isPublic ? slug : undefined,
        // Public groups always publish the description publicly — opting
        // out would mean nothing for non-members to see.
        public_description: isPublic && trimmedDescription ? trimmedDescription : undefined,
        // Join allowlist (literal whitelist). Only meaningful for public groups.
        join_allowed_tiers: isPublic ? joinPresetToTiers(joinPreset) : "",
        avatar_url: avatarCid ?? undefined,
        public_avatar_cid: isPublic ? (avatarCid ?? undefined) : undefined,
      });

      if (!conversation?.conversation_id) {
        throw new Error("Failed to create group");
      }

      const conversationId = conversation.conversation_id;

      // Refresh conversations list
      await refresh();

      // Close modal and navigate
      onClose();
      onGroupCreated?.(conversationId);
      router.push(`/chat/${conversationId}`);
    } catch (error) {
      logger.error(
        "groups.create_failed",
        error instanceof Error ? error : new Error(String(error)),
      );
      showAlert(
        "Error",
        formatUserError(
          humanizePrivateGroupError(error, {
            message: "Couldn't create the group. Try again.",
            code: "GRP-037",
          }),
        ),
      );
    } finally {
      setIsCreating(false);
      setCreationStep("idle");
    }
  }, [
    groupName,
    groupDescription,
    userId,
    members,
    selectedImageUri,
    isPublic,
    slug,
    slugReady,
    creatorTier,
    joinPreset,
    createConversation,
    refresh,
    onClose,
    onGroupCreated,
    router,
  ]);

  // Get creation step text
  const getStepText = () => {
    switch (creationStep) {
      case "creating":
        return "Creating group...";
      case "uploading":
        return "Uploading photo...";
      default:
        return "Create Group";
    }
  };

  // Handle close - prevent closing while creating
  const handleClose = useCallback(() => {
    if (!isCreating) {
      onClose();
    }
  }, [isCreating, onClose]);

  return (
    <LockAwareModal
      visible={visible}
      onDismiss={afterDismiss.onDismiss}
      animationType="slide"
      // iOS: fullScreen (not pageSheet) so the sheet cannot be swiped down to
      // dismiss — this is a multi-step form and an accidental swipe would drop
      // the user's input. Android has no swipe-to-dismiss to begin with.
      presentationStyle={Platform.OS === "ios" ? "fullScreen" : undefined}
      onRequestClose={handleClose}
    >
      <View
        style={{
          flex: 1,
          backgroundColor: theme.colors.background,
          // fullScreen on iOS (and the Android Modal) draws under the status
          // bar, so reserve the top inset on both platforms.
          paddingTop: insets.top,
        }}
      >
        <View style={styles.modalHeader}>
          {/* Left slot: Cancel on step 1, Back on step 2. */}
          {step === "details" ? (
            <Pressable
              onPress={handleClose}
              disabled={isCreating}
              style={[styles.modalHeaderCancel, isCreating && styles.modalHeaderCancelDisabled]}
              hitSlop={8}
            >
              <Text style={styles.modalHeaderCancelText}>Cancel</Text>
            </Pressable>
          ) : (
            <Pressable
              onPress={() => setStep("details")}
              disabled={isCreating}
              style={[styles.modalHeaderCancel, isCreating && styles.modalHeaderCancelDisabled]}
              hitSlop={8}
            >
              <Text style={styles.modalHeaderCancelText}>Back</Text>
            </Pressable>
          )}
          <Text style={styles.modalHeaderTitle}>New Group</Text>
          {/* Right slot: empty on step 1, Cancel on step 2. */}
          {step === "details" ? (
            <View style={styles.modalHeaderSpacer} />
          ) : (
            <Pressable
              onPress={handleClose}
              disabled={isCreating}
              style={[styles.modalHeaderRightBtn, isCreating && styles.modalHeaderCancelDisabled]}
              hitSlop={8}
            >
              <Text style={styles.modalHeaderCancelText}>Cancel</Text>
            </Pressable>
          )}
        </View>

        <KeyboardAvoidingView
          style={{ flex: 1 }}
          behavior={Platform.OS === "ios" ? "padding" : "height"}
          keyboardVerticalOffset={0}
        >
          <ScrollView
            style={{ flex: 1 }}
            contentContainerStyle={[
              styles.container,
              // The primary CTA is pinned in a footer below this ScrollView, so
              // the scroll itself only needs a small bottom gap under the last
              // field.
              { paddingBottom: 20, flexGrow: 1 },
            ]}
            showsVerticalScrollIndicator={true}
            keyboardShouldPersistTaps="handled"
            nestedScrollEnabled
          >
            {step === "details" && (
              <>
                {/* Avatar Section */}
                <View style={styles.avatarSection}>
                  <TouchableOpacity
                    onPress={handlePickImage}
                    disabled={isCreating}
                    activeOpacity={0.7}
                  >
                    <View style={styles.avatarContainer}>
                      {selectedImageUri ? (
                        <Image source={{ uri: selectedImageUri }} style={styles.avatarImage} />
                      ) : (
                        <View style={styles.avatarPlaceholder}>
                          <IconSymbol name="photo" size={32} color={theme.colors.textSecondary} />
                        </View>
                      )}
                      <View style={styles.avatarBadge}>
                        <IconSymbol
                          name={selectedImageUri ? "pencil" : "plus"}
                          size={14}
                          color="#000000"
                        />
                      </View>
                    </View>
                  </TouchableOpacity>

                  {selectedImageUri && (
                    <TouchableOpacity
                      onPress={handleRemoveImage}
                      disabled={isCreating}
                      style={styles.removeButton}
                    >
                      <Text style={styles.removeButtonText}>Remove</Text>
                    </TouchableOpacity>
                  )}

                  <Text style={styles.avatarHint}>
                    {selectedImageUri ? "Tap to change photo" : "Tap to add a group photo"}
                  </Text>
                </View>

                {/* Group Name Input */}
                <View style={styles.inputSection}>
                  <Text style={styles.inputLabel}>GROUP NAME</Text>
                  <PrivateTextInput
                    style={styles.textInput}
                    value={groupName}
                    onChangeText={setGroupName}
                    placeholder="Enter group name"
                    placeholderTextColor={theme.colors.textSecondary}
                    autoFocus
                    editable={!isCreating}
                    maxLength={50}
                  />
                </View>

                {/* Group Description Input (Optional) */}
                <View style={styles.inputSection}>
                  <Text style={styles.inputLabel}>DESCRIPTION (OPTIONAL)</Text>
                  <PrivateTextInput
                    style={[styles.textInput, styles.descriptionInput]}
                    value={groupDescription}
                    onChangeText={setGroupDescription}
                    placeholder="What's this group about?"
                    placeholderTextColor={theme.colors.textSecondary}
                    editable={!isCreating}
                    maxLength={100}
                    multiline
                    numberOfLines={2}
                    textAlignVertical="top"
                  />
                </View>

                {/* Group type selector (Phase B) */}
                <View style={styles.inputSection}>
                  <Text style={styles.inputLabel}>GROUP TYPE</Text>
                  <View style={discoverStyles.warningRow}>
                    <IconSymbol
                      name="exclamationmark.triangle"
                      size={13}
                      color={theme.colors.textSecondary}
                    />
                    <Text
                      style={[discoverStyles.warningText, { color: theme.colors.textSecondary }]}
                    >
                      This cannot be changed later
                    </Text>
                  </View>
                  <View style={discoverStyles.segmentRow}>
                    <TouchableOpacity
                      onPress={() => setIsPublic(false)}
                      disabled={isCreating}
                      activeOpacity={0.7}
                      style={[
                        discoverStyles.segment,
                        {
                          borderColor: theme.colors.border,
                          backgroundColor: !isPublic
                            ? theme.colors.primary
                            : "rgba(255,255,255,0.04)",
                        },
                      ]}
                    >
                      <View style={discoverStyles.segmentTitleRow}>
                        <IconSymbol
                          name="lock.shield.fill"
                          size={14}
                          color={!isPublic ? "#000" : theme.colors.text}
                        />
                        <Text
                          style={[
                            discoverStyles.segmentTitle,
                            { color: !isPublic ? "#000" : theme.colors.text, marginLeft: 4 },
                          ]}
                        >
                          Private
                        </Text>
                      </View>
                      <Text
                        style={[
                          discoverStyles.segmentSubtitle,
                          { color: !isPublic ? "rgba(0,0,0,0.7)" : theme.colors.textSecondary },
                        ]}
                      >
                        {GROUP_TYPE_CHOICE_COPY.private}
                      </Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      onPress={() =>
                        canCreatePublicGroup(creatorTier)
                          ? setIsPublic(true)
                          : setUpgradeReason("public-group")
                      }
                      disabled={isCreating}
                      activeOpacity={0.7}
                      style={[
                        discoverStyles.segment,
                        {
                          borderColor: theme.colors.border,
                          backgroundColor: isPublic
                            ? theme.colors.primary
                            : "rgba(255,255,255,0.04)",
                          // FREE tier: public groups are a paid feature — show the
                          // option but locked (tap surfaces the upgrade prompt).
                          opacity: canCreatePublicGroup(creatorTier) ? 1 : 0.5,
                        },
                      ]}
                    >
                      <View style={discoverStyles.segmentTitleRow}>
                        <IconSymbol
                          name={canCreatePublicGroup(creatorTier) ? "network" : "lock.fill"}
                          size={14}
                          color={isPublic ? "#000" : theme.colors.text}
                        />
                        <Text
                          style={[
                            discoverStyles.segmentTitle,
                            { color: isPublic ? "#000" : theme.colors.text, marginLeft: 4 },
                          ]}
                        >
                          Public
                        </Text>
                      </View>
                      <Text
                        style={[
                          discoverStyles.segmentSubtitle,
                          { color: isPublic ? "rgba(0,0,0,0.7)" : theme.colors.textSecondary },
                        ]}
                      >
                        {GROUP_TYPE_CHOICE_COPY.public}
                      </Text>
                    </TouchableOpacity>
                  </View>
                  {creatorTier === "FREE" && (
                    // The plan's own limits, where a Free account chooses.
                    <Text
                      style={[
                        discoverStyles.warningText,
                        { color: theme.colors.textSecondary, marginLeft: 0, marginTop: 8 },
                      ]}
                    >
                      {GROUP_TYPE_CHOICE_COPY.free}
                    </Text>
                  )}

                  {isPublic && (
                    <>
                      {/*
                        THE PROMISE, WHERE IT IS MADE.

                        A public group keeps a permanent history that every
                        member can read, including everything said before they
                        joined. That is the feature — and it is a weaker
                        guarantee than the one a private group or a DM makes,
                        so the person choosing it has to be told, at the moment
                        they choose, and not in a document nobody opens.
                      */}
                      <View
                        style={{
                          marginTop: 12,
                          padding: 10,
                          borderRadius: 10,
                          backgroundColor: "rgba(255,255,255,0.04)",
                          borderWidth: 1,
                          borderColor: theme.colors.border,
                        }}
                      >
                        <Text
                          style={{
                            color: theme.colors.textSecondary,
                            fontSize: 12,
                            lineHeight: 17,
                          }}
                        >
                          History here is permanent. Everyone who joins can read everything ever
                          said, including messages sent before they arrived — and a member whose
                          device is compromised exposes what they have read. Private groups keep no
                          history for new members.
                        </Text>
                      </View>
                      <View style={{ marginTop: 12 }}>
                        <Text style={styles.inputLabel}>HANDLE / SLUG</Text>
                        <View style={discoverStyles.slugInputWrapper}>
                          <Text
                            style={[
                              discoverStyles.slugPrefix,
                              { color: theme.colors.textSecondary },
                            ]}
                          >
                            @
                          </Text>
                          <PrivateTextInput
                            style={[styles.textInput, discoverStyles.slugInput]}
                            value={slug}
                            onChangeText={handleSlugChange}
                            placeholder="my-cool-group"
                            placeholderTextColor={theme.colors.textSecondary}
                            autoCapitalize="none"
                            noSuggestions
                            editable={!isCreating}
                            maxLength={30}
                          />
                          {slugCheckState === "checking" && (
                            <Spinner size={20} tone="brand" style={{ marginLeft: 8 }} />
                          )}
                          {slugCheckState === "available" && (
                            <Text
                              style={{ marginLeft: 8, color: theme.colors.success || "#10B981" }}
                            >
                              ✓
                            </Text>
                          )}
                          {(slugCheckState === "taken" ||
                            slugCheckState === "invalid" ||
                            slugCheckState === "failed") && (
                            <Text style={{ marginLeft: 8, color: theme.colors.error || "#EF4444" }}>
                              ✗
                            </Text>
                          )}
                        </View>
                        {slugError && (
                          <Text
                            style={[
                              discoverStyles.helperText,
                              { color: theme.colors.error || "#EF4444" },
                            ]}
                          >
                            {slugError}
                          </Text>
                        )}
                        {!slugError && slug && slugCheckState === "available" && ENV.LINK_HOST && (
                          <Text
                            style={[
                              discoverStyles.helperText,
                              { color: theme.colors.textSecondary },
                            ]}
                          >
                            Share link: {ENV.LINK_HOST}/{slug}
                          </Text>
                        )}
                      </View>

                      {/* Who can request to join (literal whitelist). */}
                      <View style={{ marginTop: 8 }}>
                        <Text style={[styles.inputLabel, { marginBottom: 6 }]}>WHO CAN JOIN</Text>
                        <View style={{ flexDirection: "row", gap: 8 }}>
                          {(
                            [
                              {
                                p: "OPEN" as JoinPreset,
                                label: "Open",
                                color: theme.colors.primary,
                              },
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
                            const selected = joinPreset === opt.p;
                            // VIP-only is a VIP's to set: shown, but locked —
                            // the tap says why.
                            const allowed = canSetJoinPreset(creatorTier, opt.p);
                            return (
                              <TouchableOpacity
                                key={opt.p}
                                disabled={isCreating}
                                onPress={() =>
                                  allowed
                                    ? setJoinPreset(opt.p)
                                    : setUpgradeReason("vip-only-group")
                                }
                                style={{
                                  flex: 1,
                                  paddingVertical: 8,
                                  borderRadius: 10,
                                  borderWidth: 1,
                                  alignItems: "center",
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
                        <Text
                          style={[
                            discoverStyles.helperText,
                            { color: theme.colors.textSecondary, marginTop: 6 },
                          ]}
                        >
                          {JOIN_PRESET_HELP[joinPreset]}
                        </Text>
                      </View>
                    </>
                  )}
                </View>
              </>
            )}

            {step === "members" && (
              <>
                {/* Step 2 — invite members (optional). Back now lives in the
                    modal header (top-left). */}
                <Text style={[styles.inputLabel, { marginTop: 4 }]}>INVITE MEMBERS (OPTIONAL)</Text>

                <Text
                  style={[styles.avatarHint, { textAlign: "left", marginTop: 4, marginBottom: 12 }]}
                >
                  Invited members will receive a request to join. They can accept or decline.
                </Text>

                {/* Search input */}
                <View style={styles.inputSection}>
                  <PrivateTextInput
                    style={styles.textInput}
                    value={memberSearchQuery}
                    onChangeText={setMemberSearchQuery}
                    placeholder="Search friends..."
                    placeholderTextColor={theme.colors.textSecondary}
                    autoCapitalize="none"
                    noSuggestions
                    editable={!isCreating}
                  />
                </View>

                {/* Selection summary */}
                {(() => {
                  const limit = GROUP_MEMBER_LIMIT[creatorTier];
                  const totalAfter = members.length + 1; // creator
                  const remaining = limit !== null ? Math.max(0, limit - totalAfter) : null;
                  if (members.length === 0 && remaining === null) return null;
                  return (
                    <Text style={[styles.membersLabel, { marginBottom: 8 }]}>
                      {members.length} selected
                      {remaining !== null && ` · ${remaining} more allowed (Free tier)`}
                    </Text>
                  );
                })()}

                {/* Friends list */}
                {blocksError && !blocksRead ? (
                  // A read that failed is said, with a retry, not a spinner for ever.
                  <View style={discoverStyles.friendsEmpty}>
                    <Text
                      style={[
                        discoverStyles.friendsEmptyText,
                        { color: theme.colors.textSecondary },
                      ]}
                    >
                      Could not read who you have blocked, so nobody can be offered yet.
                    </Text>
                    <TouchableOpacity onPress={retryBlocks} accessibilityRole="button">
                      <Text style={{ color: theme.colors.primary, marginTop: 8 }}>Try again</Text>
                    </TouchableOpacity>
                  </View>
                ) : isLoadingFriends || !blocksRead ? (
                  <View style={discoverStyles.friendsLoading}>
                    <Spinner size={20} tone="brand" />
                  </View>
                ) : filteredFriends.length === 0 ? (
                  <View style={discoverStyles.friendsEmpty}>
                    <Text
                      style={[
                        discoverStyles.friendsEmptyText,
                        { color: theme.colors.textSecondary },
                      ]}
                    >
                      {memberSearchQuery
                        ? "No friends match your search"
                        : "You have no friends yet"}
                    </Text>
                  </View>
                ) : (
                  <View>
                    {filteredFriends.map(user => {
                      const isSelected = memberIds.has(user.user_id || "");
                      // Tier resolved for the BADGE color only — accepted friends
                      // are never tier-locked out of a group add.
                      // Unknown (the server did not say) draws no badge, as FREE does.
                      const friendTier = user.user_id ? friendTiers.get(user.user_id) : undefined;
                      const tierBadgeColor = friendTier ? TIER_COLORS[friendTier] : null;
                      const friendAvatar = resolveUserAvatarInfo(user);
                      const hasCustomAvatar = friendAvatar.isCustom;
                      const avatarEncryptionKey = friendAvatar.encryptionKey;

                      return (
                        <TouchableOpacity
                          key={user.user_id}
                          onPress={() => toggleMember(user)}
                          disabled={isCreating}
                          activeOpacity={0.7}
                          style={[
                            discoverStyles.friendRow,
                            { borderBottomColor: theme.colors.border },
                          ]}
                        >
                          <UserAvatar
                            avatarUrl={user.profile_picture_url}
                            displayName={knownPeerName(user) ?? undefined}
                            size="small"
                            userId={user.user_id}
                            encryptionKey={hasCustomAvatar ? avatarEncryptionKey : undefined}
                            isUserAvatar={hasCustomAvatar}
                          />
                          <View style={discoverStyles.friendRowInfo}>
                            <View style={discoverStyles.friendRowNameLine}>
                              <Text
                                style={[discoverStyles.friendRowName, { color: theme.colors.text }]}
                              >
                                {peerDisplayName(user)}
                              </Text>
                              {tierBadgeColor && (
                                <IconSymbol
                                  name="checkmark.seal.fill"
                                  size={14}
                                  color={tierBadgeColor}
                                />
                              )}
                            </View>
                            {verifiedHandle(user) !== null && (
                              <Text
                                style={[
                                  discoverStyles.friendRowHandle,
                                  { color: theme.colors.textSecondary },
                                ]}
                              >
                                {verifiedHandle(user)}
                              </Text>
                            )}
                          </View>
                          <View style={discoverStyles.rowEndSlot}>
                            <View
                              style={[
                                discoverStyles.checkboxBox,
                                {
                                  borderColor: isSelected
                                    ? theme.colors.primary
                                    : theme.colors.border,
                                },
                              ]}
                            >
                              {isSelected && (
                                <Text
                                  style={{
                                    color: theme.colors.primary,
                                    fontSize: 14,
                                    fontWeight: "700",
                                  }}
                                >
                                  ✓
                                </Text>
                              )}
                            </View>
                          </View>
                        </TouchableOpacity>
                      );
                    })}
                  </View>
                )}
              </>
            )}
          </ScrollView>
        </KeyboardAvoidingView>

        {/* Pinned CTA footer — OUTSIDE the ScrollView AND the KeyboardAvoidingView.
            Out of the scroll so the primary button is always visible; out of the
            height-based KAV because on Android that KAV did not reach the bottom
            and left a large black gap below the button. A full-screen Modal on
            Android draws edge-to-edge, so paddingBottom carries the safe-area
            inset to clear the system navigation bar. */}
        <View style={[styles.footer, { paddingBottom: insets.bottom + 12 }]}>
          {step === "details" ? (
            <TouchableOpacity
              style={[styles.createButton, !groupName.trim() && styles.createButtonDisabled]}
              onPress={async () => {
                const trimmedName = groupName.trim();
                if (!trimmedName) {
                  showAlert("Error", "Please enter a group name");
                  return;
                }
                if (isPublic && !(await slugReady())) return;
                setStep("members");
              }}
              disabled={!groupName.trim()}
              activeOpacity={0.7}
            >
              <Text style={styles.createButtonText}>Next</Text>
            </TouchableOpacity>
          ) : (
            <TouchableOpacity
              style={[styles.createButton, isCreating && styles.createButtonDisabled]}
              onPress={handleCreateGroup}
              disabled={isCreating}
              activeOpacity={0.7}
            >
              {isCreating ? (
                <View style={styles.loadingContainer}>
                  <Spinner size={20} tone="onPrimary" />
                  <Text style={styles.createButtonText}>{getStepText()}</Text>
                </View>
              ) : (
                <Text style={styles.createButtonText}>
                  {members.length === 0
                    ? "Skip & Create"
                    : `Create with ${members.length} ${members.length === 1 ? "invite" : "invites"}`}
                </Text>
              )}
            </TouchableOpacity>
          )}
        </View>

        <UpgradeRequiredModal
          visible={upgradeReason !== null}
          reason={upgradeReason ?? "message-tier"}
          currentTier={creatorTier}
          onClose={() => setUpgradeReason(null)}
          onLeaveForPlans={openPlans => {
            afterDismiss.then(openPlans);
            onClose();
          }}
        />
      </View>
    </LockAwareModal>
  );
}

import { StyleSheet } from "react-native";
import { resolveUserAvatarInfo } from "@/shared/avatarContext";
import { peerDisplayName, verifiedHandle, knownPeerName } from "@/shared/formatters/userDisplay";
import { useVerifiedHandles } from "@/presentation/hooks/useVerifiedHandles";
import { ENV } from "@/config/env";

const discoverStyles = StyleSheet.create({
  section: {
    marginTop: 8,
    marginBottom: 16,
    padding: 12,
    borderRadius: 12,
  },
  toggleRow: {
    flexDirection: "row",
    alignItems: "center",
  },
  slugInputWrapper: {
    flexDirection: "row",
    alignItems: "center",
  },
  slugPrefix: {
    marginRight: 4,
    fontSize: 16,
  },
  slugInput: {
    flex: 1,
  },
  helperText: {
    marginTop: 6,
    fontSize: 12,
  },
  checkboxRow: {
    marginTop: 12,
  },
  checkbox: {
    flexDirection: "row",
    alignItems: "center",
  },
  checkboxBox: {
    width: 20,
    height: 20,
    borderRadius: 4,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  checkboxLabel: {
    flex: 1,
    fontSize: 13,
  },
  segmentRow: {
    flexDirection: "row",
    gap: 10,
    marginTop: 4,
  },
  segment: {
    flex: 1,
    paddingVertical: 14,
    paddingHorizontal: 12,
    borderRadius: 12,
    borderWidth: 1,
    alignItems: "center",
  },
  segmentTitleRow: {
    flexDirection: "row",
    alignItems: "center",
  },
  segmentTitle: {
    fontSize: 15,
    fontWeight: "600",
  },
  segmentSubtitle: {
    fontSize: 11,
    lineHeight: 15,
    marginTop: 4,
    // What each kind protects, in two short lines: centred under the
    // title, as the segment centres it.
    textAlign: "center",
  },
  warningRow: {
    flexDirection: "row",
    alignItems: "center",
    marginTop: 4,
    marginBottom: 10,
  },
  warningText: {
    fontSize: 12,
    lineHeight: 14,
    marginLeft: 6,
    includeFontPadding: false,
  },
  membersHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: 8,
  },
  addMembersButton: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  addMembersButtonText: {
    fontSize: 14,
    fontWeight: "600",
    marginLeft: 4,
  },
  friendsLoading: {
    paddingVertical: 32,
    alignItems: "center",
  },
  friendsEmpty: {
    paddingVertical: 32,
    alignItems: "center",
    paddingHorizontal: 16,
  },
  friendsEmptyText: {
    fontSize: 14,
    textAlign: "center",
  },
  friendRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 12,
    borderBottomWidth: 1,
  },
  friendRowInfo: {
    flex: 1,
    marginLeft: 12,
    marginRight: 12,
  },
  friendRowName: {
    fontSize: 15,
    fontWeight: "600",
  },
  friendRowHandle: {
    fontSize: 12,
    marginTop: 2,
  },
  friendRowNameLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexWrap: "wrap",
  },
  tierBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: 1,
  },
  tierBadgeText: {
    fontSize: 9,
    fontWeight: "700",
    letterSpacing: 0.5,
  },
  rowEndSlot: {
    width: 28,
    alignItems: "center",
    justifyContent: "center",
  },
  vipOnlyRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginTop: 16,
    gap: 12,
  },
  vipOnlyText: {
    flex: 1,
  },
});
