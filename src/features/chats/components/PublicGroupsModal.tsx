/**
 * PublicGroupsModal
 *
 * Browse and request to join public groups.
 *
 * Behaviour:
 * - Lists groups where is_public = 1
 * - Allows search by name or slug
 * - Shows current membership state per row (member / pending / not joined)
 * - "Request to Join" sends a self-service join request to the owner/admins
 */

import type { Conversation } from "@/db/types";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { logger } from "@/infrastructure/logger";
import { useJoinRequest } from "@/presentation/hooks/useJoinRequest";
import { TIER_COLORS, joinLockFor, subscriptionService, type Tier } from "@/features/subscription";
import {
  UpgradeRequiredModal,
  type UpgradeReason,
} from "@/features/subscription/components/UpgradeRequiredModal";
import { useTheme } from "@/ui/theme";
import { AppModal, UserAvatar } from "@/ui";
import { useAfterModalDismiss } from "@/shared/hooks/useAfterModalDismiss";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { useAuthUser } from "@/shared/hooks";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  InteractionManager,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from "react-native";
import { Spinner } from "@/ui/motion";
import { PrivateTextInput } from "@/ui/PrivateTextInput";
import { showAlert } from "@/shared/alert";
import { humanizeError, formatUserError } from "@/shared/errorMessages";

interface PublicGroupsModalProps {
  visible: boolean;
  onClose: () => void;
}

interface GroupRowProps {
  group: Conversation;
  onRequestJoin: (conversationId: string) => Promise<void>;
  onCancelRequest: (conversationId: string) => Promise<void>;
  onOpenChat: (conversationId: string) => void;
  onOpenPreview: (group: Conversation) => void;
  membership: "ACTIVE" | "PENDING" | "DECLINED" | "NONE";
  isPending: boolean;
  myTier: Tier;
  onTierBlocked: (requiredTier: Tier) => void;
}

function GroupRow({
  group,
  onRequestJoin,
  onCancelRequest,
  onOpenChat,
  onOpenPreview,
  membership,
  isPending,
  myTier,
  onTierBlocked,
}: GroupRowProps) {
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  // The locked state comes from the one rule the group preview uses as well, so the two doors into a group cannot disagree: a non-member whose
  // tier the group does not admit sees the cheapest tier that unlocks it and its
  // label, and the tap opens the upgrade sheet. Every read below is already
  // limited to NONE/DECLINED by the branches above it, as it was before.
  const requirement = joinLockFor(membership, myTier, group.join_allowed_tiers);
  const tierAllowed = requirement === null;
  const requiredTier: Tier = requirement?.requiredTier ?? "PREMIUM";
  const restrictionAccent = TIER_COLORS[requiredTier] || theme.colors.primary;
  const restrictionLabel = requirement?.label ?? "";

  const handlePress = useCallback(() => {
    if (!group.conversation_id) return;
    if (membership === "ACTIVE") {
      onOpenChat(group.conversation_id);
      return;
    }
    if (membership === "PENDING") {
      // Tapping a pending request withdraws it.
      onCancelRequest(group.conversation_id);
      return;
    }
    if (!tierAllowed) {
      onTierBlocked(requiredTier);
      return;
    }
    onRequestJoin(group.conversation_id);
  }, [
    group.conversation_id,
    membership,
    tierAllowed,
    requiredTier,
    onTierBlocked,
    onRequestJoin,
    onCancelRequest,
    onOpenChat,
  ]);

  let buttonLabel = "Request to Join";
  let buttonDisabled = isPending;
  if (membership === "ACTIVE") {
    buttonLabel = "Open";
    buttonDisabled = false;
  } else if (membership === "PENDING") {
    // Tappable: withdraws the pending request. Disabled only mid-flight
    // (isPending) so a double-tap can't fire the cancel twice.
    buttonLabel = "Cancel request";
    buttonDisabled = isPending;
  } else if (!tierAllowed) {
    buttonLabel = restrictionLabel;
  }

  return (
    <View style={styles.row}>
      {/* Only the AVATAR opens the group preview — tapping the name/description
          area does nothing; the action button keeps its own handler. */}
      <TouchableOpacity activeOpacity={0.7} onPress={() => onOpenPreview(group)} hitSlop={8}>
        <UserAvatar
          avatarUrl={group.public_avatar_cid || group.avatar_url}
          displayName={group.name || "Group"}
          size="medium"
          variant="rounded"
          isGroupAvatar
        />
      </TouchableOpacity>
      <View style={styles.rowInfo}>
        <View style={styles.nameLine}>
          <Text style={styles.groupName} numberOfLines={1}>
            {group.name || "Untitled Group"}
          </Text>
        </View>
        {group.slug && (
          <Text style={styles.groupSlug} numberOfLines={1}>
            @{group.slug}
          </Text>
        )}
        {(group.public_description || group.description) && (
          <Text style={styles.groupDescription} numberOfLines={1} ellipsizeMode="tail">
            {group.public_description || group.description}
          </Text>
        )}
      </View>
      <TouchableOpacity
        style={[
          styles.actionButton,
          buttonDisabled && membership !== "PENDING" && styles.actionButtonDisabled,
          // Apply the locked-state tint for both NONE and DECLINED so we don't
          // leak the default cyan `actionButton` background through.
          !tierAllowed &&
            (membership === "NONE" || membership === "DECLINED") && {
              backgroundColor: `${restrictionAccent}26`,
              borderWidth: 1,
              borderColor: `${restrictionAccent}55`,
            },
          // Pending state — orange tint to signal waiting for owner approval.
          membership === "PENDING" && {
            backgroundColor: "#FF950026",
            borderWidth: 1,
            borderColor: "#FF950055",
          },
        ]}
        onPress={handlePress}
        disabled={buttonDisabled}
        activeOpacity={0.7}
      >
        {isPending ? (
          <Spinner size={20} tone="onPrimary" />
        ) : !tierAllowed && (membership === "NONE" || membership === "DECLINED") ? (
          <View style={styles.lockedActionContent}>
            <IconSymbol name="lock.fill" size={11} color={restrictionAccent} />
            {/* Translucent label — the gold lock icon carries the meaning,
                the text fades back to keep the chip visually quiet. */}
            <Text style={[styles.actionButtonText, { color: `${restrictionAccent}99` }]}>
              {buttonLabel}
            </Text>
          </View>
        ) : membership === "PENDING" ? (
          <Text style={[styles.actionButtonText, { color: "#FF9500" }]}>{buttonLabel}</Text>
        ) : (
          <Text style={styles.actionButtonText}>{buttonLabel}</Text>
        )}
      </TouchableOpacity>
    </View>
  );
}

export function PublicGroupsModal({ visible, onClose }: PublicGroupsModalProps) {
  // "View plans" opens the Plans screen once this modal has finished closing.
  const afterDismiss = useAfterModalDismiss();
  const { theme } = useTheme();
  const { userId } = useAuthUser();
  const router = useGuardedRouter();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const joinRequest = useJoinRequest(userId || "");

  const [groups, setGroups] = useState<Conversation[]>([]);
  const [loading, setLoading] = useState(false);
  // Discovery is a genuine network read (not local-first), so it must fail
  // visibly with a retry instead of an infinite spinner when the gateway is
  // degraded. `retryNonce` re-triggers the load effect; `forceNextRef` makes the
  // NEXT load bypass the circuit breaker (explicit user retry).
  const [error, setError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const forceNextRef = useRef(false);
  const handleRetry = useCallback(() => {
    forceNextRef.current = true;
    setRetryNonce(n => n + 1);
  }, []);
  const [searchQuery, setSearchQuery] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [memberships, setMemberships] = useState<
    Map<string, "ACTIVE" | "PENDING" | "DECLINED" | "NONE">
  >(new Map());
  const [submittingFor, setSubmittingFor] = useState<string | null>(null);
  const [myTier, setMyTier] = useState<Tier>("FREE");
  const [upgradeReason, setUpgradeReason] = useState<UpgradeReason | null>(null);
  // The tier the tapped locked group requires — set when a row fires onTierBlocked
  // so the upgrade modal shows the right tier (Premium vs VIP), not a hardcoded one.
  const [blockedTier, setBlockedTier] = useState<Tier>("PREMIUM");

  // Resolve current user's tier so we can mark tier-restricted groups as
  // locked in the row UI. Whitelist semantics; see canJoinPublicGroup().
  useEffect(() => {
    if (!visible || !userId) return;
    let cancelled = false;
    subscriptionService
      .resolveTier(userId)
      .then(({ tier }) => {
        if (!cancelled) setMyTier(tier);
      })
      .catch(err => console.warn("[PublicGroupsModal] resolveTier failed:", err));
    return () => {
      cancelled = true;
    };
  }, [visible, userId]);

  // Debounce search
  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(searchQuery.trim()), 300);
    return () => clearTimeout(t);
  }, [searchQuery]);

  // Reset state when the modal is closed so the next open starts fresh
  useEffect(() => {
    if (!visible) {
      setGroups([]);
      setLoading(false);
      setError(null);
      setSearchQuery("");
      setDebouncedSearch("");
      setMemberships(new Map());
    }
  }, [visible]);

  // Load groups whenever the modal opens or search changes.
  // NOTE: we deliberately exclude `joinRequest` from the dep array — it's a hook
  // result whose identity changes on every render and would cause an infinite
  // re-fetch loop (and the loading↔empty flicker).
  useEffect(() => {
    if (!visible) return;
    let cancelled = false;

    // An explicit user retry bypasses the breaker for this one attempt.
    const bypassCircuit = forceNextRef.current;
    forceNextRef.current = false;

    (async () => {
      setLoading(true);
      setError(null);
      try {
        const infra = getLocalFirstInfra();
        const searchResult = await infra.rpc.invoke<
          { query: string; limit: number },
          {
            groups: Array<{
              conversation_id: string;
              created_by: string | null;
              [k: string]: unknown;
            }>;
          }
        >(
          "discovery.search-groups",
          { query: debouncedSearch, limit: 50 },
          // Interactive read → short deadline (not the 30s default) so a degraded
          // gateway surfaces an error+retry fast instead of an endless spinner.
          { timeoutMs: 8000, bypassCircuit },
        );
        const results = searchResult.groups ?? [];
        if (cancelled) return;

        // Resolve membership for each group, then hide groups the user is already in
        if (userId && results.length > 0) {
          const map = new Map<string, "ACTIVE" | "PENDING" | "DECLINED" | "NONE">();
          await Promise.all(
            results.map(async g => {
              if (!g.conversation_id) return;
              try {
                const m = await joinRequest.checkExistingMembership(g.conversation_id);
                map.set(g.conversation_id, m.status);
              } catch {
                map.set(g.conversation_id, "NONE");
              }
            }),
          );
          if (cancelled) return;

          setMemberships(map);
          setGroups(results as unknown as Conversation[]);
        } else {
          setGroups(results as unknown as Conversation[]);
        }
      } catch (err) {
        if (!cancelled) {
          logger.warn("public_groups.load_failed", {
            error: err instanceof Error ? err.message : String(err),
          });
          setError("Couldn't load public groups. Check your connection and try again.");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, debouncedSearch, userId, retryNonce]);

  const handleRequestJoin = useCallback(
    async (conversationId: string) => {
      try {
        setSubmittingFor(conversationId);
        // Pass the discovered group as a fallback: it is NOT in the local DB
        // (you are not a member), so requestToJoinGroup would otherwise hard-fail
        // with "Group not found". The hook upserts it locally + sends the request.
        const discovered = groups.find(g => g.conversation_id === conversationId);
        await joinRequest.requestToJoinGroup(conversationId, discovered as any);
        setMemberships(prev => {
          const next = new Map(prev);
          next.set(conversationId, "PENDING");
          return next;
        });
        // Feedback is the button flipping to "Cancel request" — no blocking
        // Alert (iOS re-presents the sheet over it) and no parent refresh: a
        // PENDING request doesn't change the chats list, and the local
        // setMemberships above already updates this row. Refreshing the parent
        // here was extra re-render churn that flickered the sheet on iOS. When
        // the request is later APPROVED, the chats list updates reactively via
        // the sync apply handler — no manual refresh needed.
      } catch (err) {
        showAlert(
          "Could not send request",
          formatUserError(
            humanizeError(err, {
              message: "Couldn't send the request. Try again.",
              code: "GRP-004",
            }),
          ),
        );
      } finally {
        setSubmittingFor(null);
      }
    },
    [joinRequest, groups],
  );

  const handleCancelRequest = useCallback(
    async (conversationId: string) => {
      try {
        setSubmittingFor(conversationId);
        await joinRequest.cancelRequestToJoin(conversationId);
        setMemberships(prev => {
          const next = new Map(prev);
          next.set(conversationId, "NONE");
          return next;
        });
      } catch (err) {
        showAlert(
          "Could not cancel",
          formatUserError(
            humanizeError(err, { message: "Couldn't cancel. Try again.", code: "GRP-005" }),
          ),
        );
      } finally {
        setSubmittingFor(null);
      }
    },
    [joinRequest],
  );

  // Close the sheet, then navigate AFTER its dismiss animation settles. Doing
  // both at once made iOS run the sheet-hide and the screen-push animations
  // simultaneously (janky). runAfterInteractions is the RN-idiomatic "once
  // animations are done" hook — no magic timeout.
  const closeThenNavigate = useCallback(
    (path: string) => {
      onClose();
      InteractionManager.runAfterInteractions(() => router.push(path as any));
    },
    [onClose, router],
  );

  const handleOpenChat = useCallback(
    (conversationId: string) => closeThenNavigate(`/chat/${conversationId}`),
    [closeThenNavigate],
  );

  // Tapping a group row opens its preview screen (rich card + Request to Join).
  // Pass the slug so the preview can fetch the group's public info from the
  // server (the viewer may not be a member, so it isn't in the local DB).
  const handleOpenPreview = useCallback(
    (g: Conversation) => {
      if (!g.slug) return;
      closeThenNavigate(`/g/${encodeURIComponent(g.slug)}`);
    },
    [closeThenNavigate],
  );

  return (
    <AppModal
      visible={visible}
      onClose={onClose}
      title="Public Groups"
      onDismiss={afterDismiss.onDismiss}
    >
      <View style={styles.content}>
        <View style={styles.searchBox}>
          <View style={[styles.searchInputRow, { borderColor: theme.colors.border }]}>
            <PrivateTextInput
              style={[styles.searchInput, { color: theme.colors.text }]}
              value={searchQuery}
              onChangeText={setSearchQuery}
              placeholder="Search by name or @handle"
              placeholderTextColor={theme.colors.textSecondary}
              autoCapitalize="none"
              noSuggestions
            />
            {searchQuery.length > 0 && (
              <TouchableOpacity onPress={() => setSearchQuery("")} hitSlop={12}>
                <IconSymbol name="xmark" size={16} color={theme.colors.textSecondary} />
              </TouchableOpacity>
            )}
          </View>
        </View>

        {loading ? (
          <View style={styles.loadingState}>
            <Spinner size={36} tone="brand" />
          </View>
        ) : error && groups.length === 0 ? (
          // Honest failure for this genuine network read — never an endless
          // spinner. Retry forces a fresh attempt (bypassing the circuit breaker).
          <View style={styles.emptyState}>
            <IconSymbol
              name="exclamationmark.triangle"
              size={34}
              color={theme.colors.textSecondary}
            />
            <Text style={[styles.emptyText, { color: theme.colors.textSecondary }]}>{error}</Text>
            <TouchableOpacity style={styles.retryButton} onPress={handleRetry} activeOpacity={0.8}>
              <Text style={styles.retryButtonText}>Retry</Text>
            </TouchableOpacity>
          </View>
        ) : groups.length === 0 ? (
          <View style={styles.emptyState}>
            <Text style={[styles.emptyText, { color: theme.colors.textSecondary }]}>
              {debouncedSearch ? "No groups match your search" : "No public groups yet"}
            </Text>
          </View>
        ) : (
          <ScrollView
            // flex:1 bounds the ScrollView to the remaining sheet space so it
            // actually scrolls (a ScrollView with only contentContainerStyle
            // grows to its content and has nothing to scroll).
            style={{ flex: 1 }}
            contentContainerStyle={styles.list}
            nestedScrollEnabled
            showsVerticalScrollIndicator
          >
            {groups.map(g => (
              <GroupRow
                key={g.conversation_id}
                group={g}
                membership={memberships.get(g.conversation_id || "") || "NONE"}
                isPending={submittingFor === g.conversation_id}
                onRequestJoin={handleRequestJoin}
                onCancelRequest={handleCancelRequest}
                onOpenChat={handleOpenChat}
                onOpenPreview={handleOpenPreview}
                myTier={myTier}
                onTierBlocked={t => {
                  setBlockedTier(t);
                  setUpgradeReason("join-tier");
                }}
              />
            ))}
          </ScrollView>
        )}
      </View>

      <UpgradeRequiredModal
        visible={upgradeReason !== null}
        reason={upgradeReason ?? "join-tier"}
        requiredTier={blockedTier}
        currentTier={myTier}
        onClose={() => setUpgradeReason(null)}
        onLeaveForPlans={openPlans => {
          afterDismiss.then(openPlans);
          onClose();
        }}
      />
    </AppModal>
  );
}

function createStyles(theme: any) {
  return StyleSheet.create({
    searchBox: {
      paddingHorizontal: 16,
      paddingTop: 8,
      paddingBottom: 12,
    },
    // Bordered row wrapping the input + clear (×): the border lives on the row
    // so the × sits INSIDE the box; the input keeps the vertical padding so the
    // box height is unchanged.
    searchInputRow: {
      flexDirection: "row",
      alignItems: "center",
      borderWidth: 1,
      borderRadius: 12,
      paddingHorizontal: 14,
      gap: 8,
    },
    searchInput: {
      flex: 1,
      paddingVertical: 10,
      fontSize: 15,
    },
    loadingState: {
      paddingVertical: 40,
      alignItems: "center",
    },
    emptyState: {
      paddingVertical: 60,
      alignItems: "center",
      paddingHorizontal: 24,
    },
    emptyText: {
      textAlign: "center",
      fontSize: 14,
      marginTop: 12,
    },
    retryButton: {
      marginTop: 18,
      paddingVertical: 12,
      paddingHorizontal: 32,
      borderRadius: 14,
      backgroundColor: theme.colors.primary,
    },
    retryButtonText: {
      color: theme.colors.background,
      fontSize: 15,
      fontWeight: "600",
    },
    content: {
      flex: 1,
    },
    list: {
      paddingHorizontal: 16,
      // Same end-of-scroll clearance as Add Friend's list, which is 12 — this
      // was copied when that list still reserved 95pt for a CTA floating over
      // it. A later change moved that CTA into a pinned footer taking its own space
      // in layout flow and dropped the reservation, but the copy here kept it,
      // so the last group sat a third of a screen above the bottom. AppModal's
      // root already carries the bottom inset, so 12 is the whole clearance
      // needed.
      paddingBottom: 12,
    },
    row: {
      flexDirection: "row",
      alignItems: "center",
      paddingVertical: 12,
      borderBottomWidth: 1,
      borderBottomColor: theme.colors.border,
    },
    rowInfo: {
      flex: 1,
      marginLeft: 12,
      marginRight: 12,
    },
    nameLine: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
    },
    groupName: {
      fontSize: 16,
      fontWeight: "600",
      color: theme.colors.text,
      flexShrink: 1,
    },
    groupSlug: {
      fontSize: 13,
      color: theme.colors.textSecondary,
      marginTop: 2,
    },
    groupDescription: {
      fontSize: 13,
      color: theme.colors.textSecondary,
      marginTop: 4,
    },
    actionButton: {
      paddingHorizontal: 14,
      paddingVertical: 8,
      borderRadius: 8,
      backgroundColor: theme.colors.primary,
      minWidth: 100,
      alignItems: "center",
    },
    actionButtonDisabled: {
      opacity: 0.6,
    },
    actionButtonText: {
      color: "#000",
      fontSize: 13,
      fontWeight: "600",
    },
    lockedActionContent: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
    },
  });
}
