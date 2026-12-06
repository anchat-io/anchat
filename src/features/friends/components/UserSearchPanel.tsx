/**
 * The user search itself: the field, the results, the selection, the tier gate and
 * the action button. ONE implementation, hosted two ways: inside `UserSearchModal` (an `AppModal`, for every picker that
 * opens it over a screen) and as the body of the Add friend → Search screen
 * (`/friend/search`, `FriendSearchScreen`). Neither host searches, selects or
 * gates anything of its own.
 *
 * Supports single selection (direct chat) and multiple selection (group chat).
 */

import type { User } from "@/db/types";
import { useFriends } from "@/presentation/hooks/useFriends";
import { useUsers } from "@/presentation/hooks/useUsers";
import {
  TIER_COLORS,
  subscriptionService,
  useTierRefreshTick,
  type Tier,
} from "@/features/subscription";
import { searchRowTier } from "@/features/friends/searchRowTier";
import { logger } from "@/infrastructure/logger";
import {
  UpgradeRequiredModal,
  type UpgradeReason,
} from "@/features/subscription/components/UpgradeRequiredModal";
import { useTheme } from "@/ui/theme";
import { UserAvatar } from "@/ui";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { useAuthUser } from "@/shared/hooks";
import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  FlatList,
  Keyboard,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TouchableOpacity,
  TouchableWithoutFeedback,
  View,
} from "react-native";
import { Spinner } from "@/ui/motion";
import { PrivateTextInput } from "@/ui/PrivateTextInput";
import { createSearchSubmit } from "@/features/friends/searchSubmit";
import { useUserSearchFlow } from "../hooks/useUserSearchFlow";
import { createStyles } from "./UserSearchPanel.styles";
import {
  foundRowNote,
  searchableUserQuery,
  userSearchEmptyState,
  type FoundRelation,
} from "@/shared/userSearchQuery";
import { userSearchFailureText } from "@/shared/errorMessages";
import { verifiedHandle, knownPeerName } from "@/shared/formatters/userDisplay";
import { useVerifiedHandles } from "@/presentation/hooks/useVerifiedHandles";
import { resolveUserAvatarInfo } from "@/shared/avatarContext";

// The canonical `users.avatar_encryption_key` column is the only place the key lives.
const getUserAvatarInfo = (user: User): { encryptionKey?: string; isCustomAvatar: boolean } => {
  const info = resolveUserAvatarInfo(user);
  return { encryptionKey: info.encryptionKey, isCustomAvatar: info.isCustom };
};

export interface UserSearchPanelProps {
  /**
   * The panel is on screen. The modal passes its `visible`; a screen that hosts
   * the panel is always active. Nothing is resolved or loaded while inactive.
   */
  active: boolean;
  onSelectUsers?: (users: User[]) => void;
  /** After a confirmed selection, once the panel has reset: the host closes (the modal) or does nothing. */
  onDone?: () => void;
  excludeUserIds?: string[];
  /**
   * What this account already is to people, by user id (the add-friend search):
   * a found account that has an entry is listed with its relation's line and
   * cannot be selected.
   */
  relations?: ReadonlyMap<string, FoundRelation>;
  actionButtonText?: string;
  isLoading?: boolean;
  /** When true, only show friends (users with ACTIVE DIRECT conversations) */
  friendsOnly?: boolean;
  /**
   * Candidate allow-list. When non-null, only users whose id is in this set are
   * shown (intersected with the friends/search list). The group pickers pass
   * `createGroupCandidates` (the local friends minus the blocks this device
   * holds); whoever may still not be invited is the admission's to refuse, by
   * name. null = no restriction.
   */
  restrictToUserIds?: string[] | null;
  /**
   * The allow-list is still being read (the blocks it filters by): nobody is offered and the
   * loading state shows, rather than a list that offers someone the read would have removed.
   */
  candidatesLoading?: boolean;
  /**
   * The allow-list could not be read: nobody is offered, and the panel says so with
   * a way to read it again — never the loading state for ever. null = no failure.
   */
  candidatesError?: { onRetry: () => void } | null;
  /** Minimum number of users that must be selected (default: 1) */
  minSelection?: number;
  /** Maximum number of users that can be selected (default: unlimited) */
  maxSelection?: number;
  /** Focus the field on mount (the Search screen; the modal does not). */
  autoFocus?: boolean;
}

/** What a host may ask of the panel: drop the query, the selection and the in-flight lookup. */
export interface UserSearchPanelHandle {
  reset: () => void;
}

export const UserSearchPanel = forwardRef<UserSearchPanelHandle, UserSearchPanelProps>(
  function UserSearchPanel(
    {
      active,
      onSelectUsers,
      onDone,
      excludeUserIds = [],
      relations,
      actionButtonText = "Start Chat",
      isLoading: isCreating = false,
      friendsOnly = false,
      restrictToUserIds = null,
      candidatesLoading = false,
      candidatesError = null,
      minSelection = 1,
      maxSelection,
      autoFocus = false,
    },
    ref,
  ) {
    const { theme } = useTheme();
    const { userId } = useAuthUser();
    const styles = useMemo(() => createStyles(), []);

    // CONTENT-stable: every parent render passes a new `excludeUserIds`
    // array reference. The previous `useMemo(() => excludeUserIds,
    // [excludeUserIds])` was a no-op (depends on the same unstable ref it
    // returns). Memoize by the joined contents instead — same IDs in same
    // order = same string = same memo value = stable downstream deps.
    // Without this the modal's loadActiveUsers useEffect re-fires every
    // parent render → setState → re-render → infinite loop → 40+ parallel
    // upsertRemoteUsersLocally calls that all crash on nested
    // runInTransaction. Eslint complains about the join() dep — that's
    // exactly the trick we want; suppress.
    const excludeUserIdsKey = excludeUserIds.join(",");
    // eslint-disable-next-line react-hooks/exhaustive-deps
    const excludeUserIdsMemo = useMemo(() => excludeUserIds, [excludeUserIdsKey]);

    // Use the useUsers hook to load and search all users (when friendsOnly is false)
    const {
      users: allUsers,
      loading: isLoadingUsers,
      error: searchError,
      answeredQuery,
      lookupTiers,
      searchUsers,
      resetUsers,
    } = useUsers({
      excludeUserIds: excludeUserIdsMemo,
      limit: 100,
      // The modal lists search results only: no browse list, so the
      // hook loads nothing on mount.
      autoLoad: false,
    });

    // Use the useFriends hook to load friends only (when friendsOnly is true)
    const {
      friends,
      loading: isLoadingFriends,
      loadFriends,
    } = useFriends({
      userId: userId || "",
      excludeUserIds: excludeUserIdsMemo,
    });

    // Select the appropriate user list based on friendsOnly prop
    const baseUsers = friendsOnly ? friends : allUsers;
    // The @handle under a name is drawn only once the server confirmed it.
    useVerifiedHandles(baseUsers);
    // Apply the server-computed candidate allow-list (group add-member: hide users
    // who blocked the group). null = no restriction. Content-stable memo by joined
    // ids (same trick as excludeUserIdsKey) so this doesn't churn renders.
    const restrictKey = restrictToUserIds ? restrictToUserIds.join(",") : null;
    const users = useMemo(() => {
      if (candidatesLoading || candidatesError) return [];
      if (restrictToUserIds === null) return baseUsers;
      const allow = new Set(restrictToUserIds);
      return baseUsers.filter(u => u.user_id != null && allow.has(u.user_id));
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [baseUsers, restrictKey, candidatesLoading, candidatesError]);
    const isLoading = (friendsOnly ? isLoadingFriends : isLoadingUsers) || candidatesLoading;

    // Tier-based gating: resolve current user's tier and bulk-fetch tiers for
    // displayed users so non-reachable rows render locked.
    // null until resolved: an unresolved tier locks nothing (it is not FREE).
    const [myTier, setMyTier] = useState<Tier | null>(null);
    const [userTiers, setUserTiers] = useState<Map<string, Tier>>(new Map());
    // The server announces a change of a listed account's tier.
    const tierRefresh = useTierRefreshTick(users.map(u => u.user_id));
    const [upgradeReason, setUpgradeReason] = useState<UpgradeReason | null>(null);

    useEffect(() => {
      if (!active || !userId) return;
      let cancelled = false;
      subscriptionService
        .resolveTier(userId)
        .then(({ tier }) => {
          if (!cancelled) setMyTier(tier);
        })
        .catch(err => console.warn("[UserSearchPanel] resolveTier failed:", err));
      return () => {
        cancelled = true;
      };
    }, [active, userId]);

    useEffect(() => {
      // Only a list of FRIENDS is related to this account, which is what `user.tiers`
      // answers for. The search's result is a stranger: its tier comes with the lookup
      // answer (`lookupTiers`) and nothing else asks for it.
      if (!active || !friendsOnly || users.length === 0) {
        setUserTiers(new Map());
        return;
      }
      let cancelled = false;
      const startedAt = Date.now();
      // ONE batched `user.tiers` (the server's word, cached) instead of N×2
      // serialized resolveTier reads; an account it leaves out stays unknown.
      subscriptionService
        .resolveTiersForUsers(users)
        .then(tierMap => {
          if (cancelled) return;
          setUserTiers(tierMap);
          logger.info("addfriend.tier_build", {
            count: users.length,
            ms: Date.now() - startedAt,
          });
        })
        .catch((err: unknown) =>
          logger.warn("addfriend.tier_build_failed", {
            err: err instanceof Error ? err.message : String(err),
          }),
        );
      return () => {
        cancelled = true;
      };
    }, [active, friendsOnly, users, tierRefresh]);

    // Use the search flow hook for selection management.
    // Close the drawer (in the modal host) BEFORE invoking onSelectUsers — onSelectUsers (e.g.
    // handleSelectUsers) navigates via router.push, which backgrounds this
    // screen. On Android, a setVisible(false) issued AFTER navigation never
    // commits (the screen owning the drawer is already suspended), so the
    // GlassBottomDrawer stayed open on top of the compose page and had to be
    // closed by hand. Closing first commits the dismiss while the screen is
    // still foreground; onSelectUsers is async and yields on its first await,
    // so the close renders before the navigation transition starts. iOS worked
    // either way; this makes Android match. `selectedUsers` is the captured
    // argument, so finish()'s internal reset does not affect it.
    const searchFlow = useUserSearchFlow(
      users,
      selectedUsers => {
        if (onSelectUsers) {
          onSelectUsers(selectedUsers);
        }
        finish();
      },
      { filterLocally: friendsOnly },
    );

    // Check if minimum selection is met
    const meetsMinSelection = searchFlow.selectedUsers.length >= minSelection;

    // Dynamic button text based on selection count and mode. The label stays
    // constant while the selection is incomplete — the CTA is permanently mounted
    // and simply disabled until it is valid, so a changing "Select N more" caption
    // would just make a stable button flicker.
    const dynamicButtonText = useMemo(() => {
      // Selecting several people at once is a group creation, not a chat, so that
      // one case overrides the label. Otherwise the caller's single label stands
      // whatever the selection — the CTA used to read "Start Conversation" with
      // nothing picked and "Start Chat" once a user was picked, two names for the
      // same action on a button that never moves.
      if (!friendsOnly && searchFlow.selectedUsers.length > 1) {
        return "Create Group";
      }
      return actionButtonText;
    }, [searchFlow.selectedUsers.length, actionButtonText, friendsOnly]);

    // Load friends when the panel becomes active. The all-users mode loads
    // nothing: it lists search results only, so an open box shows nothing.
    useEffect(() => {
      if (active && friendsOnly) loadFriends();
      // Depend on the MEMOIZED key, not the raw `excludeUserIds` array — every
      // parent render passes a new reference, which would re-fire this effect
      // each time, in turn triggering loadFriends → setState → parent
      // re-render → new reference → effect again. The resulting infinite loop
      // is what crashed the modal on open during sign-in.
    }, [active, friendsOnly, loadFriends, excludeUserIdsMemo]);

    // `searching` is true from the submit until the remote lookup resolves. The
    // lookup is ~4.5s on devnet, so during that window the modal would
    // otherwise flash "No users available" or show a stale result. Holding
    // `searching` keeps the spinner up for the whole round-trip.
    //
    // WHEN THE SERVER IS ASKED (searchSubmit.ts): on submit only —
    // the keyboard's search key or the Search button. Typing asks nothing; it
    // drops the stale result and the in-flight lookup. Every lookup spends the
    // caller's budget.
    const [searching, setSearching] = useState(false);
    const searchRef = useRef({ searchUsers, resetUsers });
    searchRef.current = { searchUsers, resetUsers };
    const submit = useMemo(
      () =>
        createSearchSubmit({
          search: q => searchRef.current.searchUsers(q),
          reset: () => searchRef.current.resetUsers(),
          setSearching,
        }),
      [],
    );

    const handleSearchChange = (query: string) => {
      searchFlow.handleSearchChange(query);
      if (!friendsOnly) submit.onType();
    };

    const handleSubmitSearch = () => {
      if (!friendsOnly) submit.onSubmit(searchFlow.searchQuery);
    };

    // Leaving the search (the modal closed, or a selection confirmed): the lookup
    // and the result are dropped for good, and the field and selection cleared.
    const reset = () => {
      submit.onClose();
      searchFlow.handleReset();
    };
    const resetRef = useRef(reset);
    resetRef.current = reset;
    useImperativeHandle(ref, () => ({ reset: () => resetRef.current() }), []);

    const finish = () => {
      reset();
      onDone?.();
    };

    const handleConfirmSelection = () => {
      searchFlow.handleConfirm();
    };

    // Handle user selection with maxSelection support
    const handleUserToggle = useCallback(
      (user: User) => {
        Keyboard.dismiss();
        const isSelected = searchFlow.selectedUsers.some(u => u.user_id === user.user_id);

        if (isSelected) {
          searchFlow.handleUserDeselect(user.user_id!);
        } else if (maxSelection === 1) {
          searchFlow.handleClearSelection();
          searchFlow.handleUserSelect(user);
        } else if (!maxSelection || searchFlow.selectedUsers.length < maxSelection) {
          searchFlow.handleUserSelect(user);
        }
      },
      [searchFlow, maxSelection],
    );

    // A looked-up stranger has no card yet: the lookup answered an id and nothing
    // else, and the card comes when the request is accepted. The
    // searcher typed the name, so the row says what they typed.
    const foundLabel = searchableUserQuery(searchFlow.searchQuery) ?? "Account found";

    // Render user item with checkmark when selected
    const renderUserItem = ({ item }: { item: User }) => {
      const isSelected = searchFlow.selectedUsers.some(u => u.user_id === item.user_id);
      const avatarInfo = getUserAvatarInfo(item);
      // UNKNOWN IS NOT FREE. A friend's tier is `user.tiers`'
      // (related accounts). A stranger just found by a lookup has the tier the
      // lookup's answer stated (an exception for that
      // one answer); null there, or no answer, is unknown: no badge and nothing
      // locked ahead of time, and the server's TIER_GATE is still the authority.
      // The two sources are never merged: the search's tier is not a related account's.
      const theirTier: Tier | null | undefined = item.user_id
        ? friendsOnly
          ? userTiers.get(item.user_id)
          : lookupTiers.get(item.user_id)
        : undefined;
      // The cross-tier gate applies ONLY to INITIATING new contact (the add-friend
      // search). In friendsOnly mode (group add-member pickers) every candidate is
      // an already-ACCEPTED friend — adding a friend to a group is not initiation,
      // and the server (participant-add) has no tier gate there either.
      // Found, and already a friend or in a request with this account: the row
      // says which, and nothing is initiated — no tier gate, no selection. Only
      // the add-friend search has relations; a picker of friends has none.
      const relation = friendsOnly || !item.user_id ? undefined : relations?.get(item.user_id);
      const { badge, refusal } = searchRowTier(myTier, theirTier, !friendsOnly && !relation);
      const reachable = refusal === null;
      const tierBadgeColor = badge ? TIER_COLORS[badge] : null;
      const nameNote = foundRowNote(relation);

      return (
        <Pressable
          style={[
            styles.userItem,
            { backgroundColor: isSelected ? "rgba(0, 206, 209, 0.1)" : "transparent" },
            !reachable && tierGateStyles.locked,
          ]}
          accessibilityState={{ disabled: !reachable || relation !== undefined }}
          onPress={() => {
            // Not selectable: no chat to start, no second request to send.
            if (relation) return;
            if (!reachable) {
              setUpgradeReason("message-tier");
              return;
            }
            handleUserToggle(item);
          }}
        >
          <UserAvatar
            displayName={knownPeerName(item) ?? undefined}
            avatarUrl={item.profile_picture_url}
            size="medium"
            userId={item.user_id}
            encryptionKey={avatarInfo.encryptionKey}
            isUserAvatar={avatarInfo.isCustomAvatar}
          />

          <View style={styles.userInfo}>
            <View style={tierGateStyles.nameLine}>
              <Text style={[styles.displayName, { color: theme.colors.text }]} numberOfLines={1}>
                {knownPeerName(item) ?? foundLabel}
              </Text>
              {tierBadgeColor && (
                <IconSymbol name="checkmark.seal.fill" size={14} color={tierBadgeColor} />
              )}
            </View>
            {verifiedHandle(item) !== null && (
              <Text
                style={[styles.username, { color: theme.colors.textSecondary }]}
                numberOfLines={1}
              >
                {verifiedHandle(item)}
              </Text>
            )}
            {refusal === null && nameNote !== null && (
              <Text
                style={[styles.username, { color: theme.colors.textSecondary }]}
                numberOfLines={1}
              >
                {nameNote}
              </Text>
            )}
            {refusal !== null && (
              <Text
                style={[styles.username, { color: theme.colors.textSecondary }]}
                accessibilityRole="alert"
              >
                {refusal}
              </Text>
            )}
          </View>

          {!reachable ? (
            <View
              style={[
                tierGateStyles.lockChip,
                {
                  backgroundColor: tierBadgeColor
                    ? `${tierBadgeColor}26`
                    : "rgba(255,255,255,0.06)",
                  borderColor: tierBadgeColor ? `${tierBadgeColor}55` : "rgba(255,255,255,0.18)",
                },
              ]}
            >
              <IconSymbol
                name="lock.fill"
                size={12}
                color={tierBadgeColor || theme.colors.textSecondary}
              />
            </View>
          ) : (
            isSelected && (
              <View style={styles.selectedIndicator}>
                <View style={styles.checkmarkCircle}>
                  <IconSymbol name="checkmark" size={14} color="#000000" />
                </View>
              </View>
            )
          )}
        </Pressable>
      );
    };

    // What an empty list says. Four facts, four states:
    // nothing searchable typed (the hint), a name typed and not yet searched (press
    // Search), a search that found no one, and a
    // search that did not happen — over the lookup budget, a failure — which says
    // so and never reads as "no one". A friends list is searched locally and says
    // only that there are none.
    const emptyState = friendsOnly
      ? null
      : userSearchEmptyState(
          searchFlow.searchQuery,
          answeredQuery,
          searchError ? userSearchFailureText(searchError) : null,
        );
    const emptyListText = emptyState ? emptyState.text : "No friends yet";
    const emptyListIcon = !emptyState
      ? "person.2"
      : emptyState.kind === "hint" || emptyState.kind === "ready"
        ? "magnifyingglass"
        : emptyState.kind === "none-found"
          ? "person.slash"
          : "exclamationmark.triangle";

    return (
      <>
        <View style={styles.container}>
          {/* Same search box as PublicGroupsModal: a static, themed TextInput at
            the top, in layout flow (the list renders below it). Clearing the
            input routes through handleSearchChange(""), which does everything
            the old floating bar's custom × button did — invalidate the
            in-flight search (seq bump) and drop the stale result. The lookup
            runs on submit only (the keyboard's search key, or the Search button
            beside the field). */}
          <View style={[styles.searchBox, styles.searchRow]}>
            <View style={[styles.searchInputRow, { flex: 1, borderColor: theme.colors.border }]}>
              <PrivateTextInput
                style={[styles.searchInput, { color: theme.colors.text }]}
                value={searchFlow.searchQuery}
                onChangeText={handleSearchChange}
                placeholder={friendsOnly ? "Search friends..." : "Exact username or invite code"}
                placeholderTextColor={theme.colors.textSecondary}
                autoCapitalize="none"
                noSuggestions
                returnKeyType="search"
                onSubmitEditing={handleSubmitSearch}
                autoFocus={autoFocus}
              />
              {searchFlow.searchQuery.length > 0 && (
                <TouchableOpacity onPress={() => handleSearchChange("")} hitSlop={12}>
                  <IconSymbol name="xmark" size={16} color={theme.colors.textSecondary} />
                </TouchableOpacity>
              )}
            </View>
            {!friendsOnly && (
              <TouchableOpacity
                onPress={handleSubmitSearch}
                disabled={searching || searchableUserQuery(searchFlow.searchQuery) === null}
                accessibilityRole="button"
                accessibilityLabel="Search"
                style={[
                  styles.searchButton,
                  {
                    backgroundColor: theme.colors.primary,
                    opacity:
                      searching || searchableUserQuery(searchFlow.searchQuery) === null ? 0.4 : 1,
                  },
                ]}
              >
                <Text style={[styles.searchButtonText, { color: theme.colors.background }]}>
                  Search
                </Text>
              </TouchableOpacity>
            )}
          </View>

          {candidatesError ? (
            <View style={styles.loadingContainer}>
              <Text style={[styles.loadingText, { color: theme.colors.textSecondary }]}>
                Could not read who you have blocked, so nobody can be offered yet.
              </Text>
              <TouchableOpacity
                onPress={candidatesError.onRetry}
                accessibilityRole="button"
                style={[styles.searchButton, { backgroundColor: theme.colors.primary }]}
              >
                <Text style={[styles.searchButtonText, { color: theme.colors.background }]}>
                  Try again
                </Text>
              </TouchableOpacity>
            </View>
          ) : searching || (isLoading && searchFlow.filteredUsers.length === 0) ? (
            <TouchableWithoutFeedback onPress={Keyboard.dismiss} accessible={false}>
              <View style={styles.loadingContainer}>
                <Spinner size={36} tone="brand" />
                <Text style={[styles.loadingText, { color: theme.colors.textSecondary }]}>
                  {friendsOnly ? "Loading friends..." : "Loading user..."}
                </Text>
              </View>
            </TouchableWithoutFeedback>
          ) : (
            <FlatList
              data={searchFlow.filteredUsers}
              renderItem={renderUserItem}
              keyExtractor={item => item.user_id!}
              scrollEnabled
              nestedScrollEnabled={true}
              style={{ flex: 1 }}
              contentContainerStyle={[styles.listContent, { flexGrow: 1 }]}
              keyboardShouldPersistTaps="handled"
              keyboardDismissMode={Platform.OS === "ios" ? "on-drag" : "none"}
              onScrollBeginDrag={Platform.OS === "ios" ? Keyboard.dismiss : undefined}
              ListEmptyComponent={
                <TouchableWithoutFeedback onPress={Keyboard.dismiss} accessible={false}>
                  <View style={[styles.emptyContainer, { flex: 1 }]}>
                    <IconSymbol name={emptyListIcon} size={48} color={theme.colors.textSecondary} />
                    <Text style={[styles.emptyText, { color: theme.colors.textSecondary }]}>
                      {emptyListText}
                    </Text>
                  </View>
                </TouchableWithoutFeedback>
              }
            />
          )}

          {/* Pinned CTA footer — same placement and styling as the Create Group
            "Next" button. In normal flow BELOW the list rather than
            floating over it, so the last row can never sit underneath it.
            The host reserves the bottom safe area (AppModal's root, the Search
            screen's container), so this footer only adds its own 12pt; the reference adds insets.bottom itself
            because it lives in a raw Modal. Shown when the minimum selection is
            met, as before.

            ALWAYS mounted and disabled while the selection is incomplete, exactly
            like the reference — not conditionally rendered. A conditional footer
            would resize the list the moment a row is picked, and the label already
            reads as an affordance in the disabled state ("Select 1 more" in
            friends-only mode, the caller's default text otherwise). */}
          <View
            style={[
              styles.footer,
              {
                backgroundColor: theme.colors.background,
                borderTopColor: theme.colors.border,
              },
            ]}
          >
            <TouchableOpacity
              style={[
                styles.createButton,
                { backgroundColor: theme.colors.primary },
                (!meetsMinSelection || isCreating) && styles.createButtonDisabled,
              ]}
              onPress={handleConfirmSelection}
              activeOpacity={0.7}
              disabled={!meetsMinSelection || isCreating}
            >
              {isCreating ? (
                <Spinner size={20} tone="onPrimary" />
              ) : (
                <Text style={styles.createButtonText}>{dynamicButtonText}</Text>
              )}
            </TouchableOpacity>
          </View>
        </View>

        {myTier !== null && (
          <UpgradeRequiredModal
            visible={upgradeReason !== null}
            reason={upgradeReason ?? "message-tier"}
            currentTier={myTier}
            onClose={() => setUpgradeReason(null)}
          />
        )}
      </>
    );
  },
);

const tierGateStyles = StyleSheet.create({
  locked: {
    opacity: 0.55,
  },
  nameLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexWrap: "wrap",
  },
  lockChip: {
    width: 24,
    height: 24,
    borderRadius: 12,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
});
