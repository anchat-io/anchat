/**
 * Blocked Users Screen
 * Shows list of blocked users and allows unblocking
 */

import { unblockText } from "@/presentation/utils/unblockText";
import React, { useMemo, useEffect, useState } from "react";
import { View, Text, FlatList, TouchableOpacity, StyleSheet } from "react-native";
import { showAlert } from "@/shared/alert";
import { doorsNotReady, formatUserError, isDoorsNotReady } from "@/shared/errorMessages";
import { Stack } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { useTheme } from "@/ui/theme";
import {
  isDeletedUser,
  DELETED_ACCOUNT_LABEL,
  peerDisplayName,
  verifiedHandle,
  knownPeerName,
} from "@/shared/formatters/userDisplay";
import { CardWrapper, UserAvatar, InnerGlassHeader } from "@/ui";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { useAuthUser } from "@/shared/hooks";
import { useBlockedUsers } from "@/presentation/hooks";
import {
  TIER_COLORS,
  getTierDisplayName,
  subscriptionService,
  useTierRefreshTick,
  type Tier,
} from "@/features/subscription";
import { createStyles } from "./BlockedUsersScreen.styles";
import { useVerifiedHandles } from "@/presentation/hooks/useVerifiedHandles";
import { avatarInfoOf } from "@/shared/avatarContext";

// The canonical column is the only place the key lives.
const getUserAvatarInfo = (
  avatarUrl?: string,
  columnKey?: string | null,
): { encryptionKey?: string; isCustomAvatar: boolean } => {
  const info = avatarInfoOf(avatarUrl, columnKey);
  return { encryptionKey: info.encryptionKey, isCustomAvatar: info.isCustom };
};

// Clears the absolute InnerGlassHeader (top:0) so the first list row doesn't
// render under it. paddingTop = insets.top + this, applied once (the style
// sheet holds no top padding of its own); mirrors the seed screens. The list
// scrolls: every row past the screen has to be reachable to be unblocked.
const HEADER_CLEARANCE = 72;

export default function BlockedUsersScreen() {
  const router = useGuardedRouter();
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const { userId } = useAuthUser();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const { blockedUsers, loading, unblockUser } = useBlockedUsers({
    userId: userId || "",
    enableRealtime: true,
  });
  // The @handle is drawn only once the server confirmed it.
  useVerifiedHandles(blockedUsers);

  // Resolve each blocked user's tier so the row renders the tier badge (mirrors
  // the Add-Friend modal). The blocked-list rows carry user_id via the
  // BlockRepository JOIN, so one batched `user.tiers` call covers the whole list.
  const [userTiers, setUserTiers] = useState<Map<string, Tier>>(new Map());
  // The server announces a change of a blocked account's tier.
  const tierRefresh = useTierRefreshTick(blockedUsers.map(u => u.user_id));
  useEffect(() => {
    if (blockedUsers.length === 0) {
      setUserTiers(new Map());
      return;
    }
    let cancelled = false;
    subscriptionService
      .resolveTiersForUsers(
        blockedUsers as Parameters<typeof subscriptionService.resolveTiersForUsers>[0],
      )
      .then(tierMap => {
        if (!cancelled) setUserTiers(tierMap);
      })
      .catch(err => console.warn("[BlockedUsers] resolveTiersForUsers failed:", err));
    return () => {
      cancelled = true;
    };
  }, [blockedUsers, tierRefresh]);

  // `name` is what the row's title shows (`peerDisplayName`): a profile that has
  // not synced has neither a display name nor a handle, and the text must say
  // what the row says, not "undefined".
  const handleUnblock = (blockedUserId: string, name: string) => {
    showAlert("Unblock User", `Are you sure you want to unblock ${name}?`, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Unblock",
        style: "destructive",
        onPress: async () => {
          try {
            const result = await unblockUser(blockedUserId);
            showAlert("Unblocked", unblockText(result, name));
          } catch (error) {
            console.error("[BlockedUsers] Error unblocking user:", error);
            if (isDoorsNotReady(error)) showAlert("Try again", formatUserError(doorsNotReady));
            else showAlert("Error", "Failed to unblock user");
          }
        },
      },
    ]);
  };

  const handleUserPress = (userId: string) => {
    router.push(`/profile/${userId}`);
  };

  const renderBlockedUser = ({ item }: { item: any }) => {
    const avatarInfo = getUserAvatarInfo(
      item.profile_picture_url,
      (item as { avatar_encryption_key?: string | null }).avatar_encryption_key,
    );
    // `blocked_user_id` is the canonical, always-present id (the `user_id`
    // alias equals it but only exists when the JOIN ran). Use it for every id
    // reference — avatar, profile nav, tier lookup, and crucially unblock
    // (passing the previously-undefined `user_id` made unblock a silent no-op).
    const blockedId: string = item.blocked_user_id;
    // UNKNOWN is not FREE: a tier the server did not say draws no badge and no label.
    const theirTier: Tier | undefined = userTiers.get(blockedId);
    const tierBadgeColor = theirTier ? TIER_COLORS[theirTier] : null;
    return (
      <TouchableOpacity activeOpacity={0.7} onPress={() => handleUserPress(blockedId)}>
        <CardWrapper style={styles.userCard}>
          <View style={styles.userContent}>
            <UserAvatar
              displayName={
                isDeletedUser(item) ? DELETED_ACCOUNT_LABEL : (knownPeerName(item) ?? undefined)
              }
              avatarUrl={item.profile_picture_url}
              size={48}
              userId={blockedId}
              encryptionKey={avatarInfo.encryptionKey}
              isUserAvatar={avatarInfo.isCustomAvatar}
            />
            <View style={styles.userInfo}>
              <View style={tierBadgeStyles.nameLine}>
                <Text style={styles.userName} numberOfLines={1}>
                  {peerDisplayName(item)}
                </Text>
                {theirTier && tierBadgeColor && (
                  <>
                    <IconSymbol name="checkmark.seal.fill" size={14} color={tierBadgeColor} />
                    <View
                      style={[
                        tierBadgeStyles.tierBadge,
                        {
                          backgroundColor: `${tierBadgeColor}26`,
                          borderColor: `${tierBadgeColor}55`,
                        },
                      ]}
                    >
                      <Text style={[tierBadgeStyles.tierBadgeText, { color: tierBadgeColor }]}>
                        {getTierDisplayName(theirTier)}
                      </Text>
                    </View>
                  </>
                )}
              </View>
              {verifiedHandle(item) !== null && (
                <Text style={styles.userHandle}>{verifiedHandle(item)}</Text>
              )}
            </View>
            <TouchableOpacity
              style={styles.unblockButton}
              onPress={() => handleUnblock(blockedId, peerDisplayName(item))}
            >
              <Text style={styles.unblockButtonText}>Unblock</Text>
            </TouchableOpacity>
          </View>
        </CardWrapper>
      </TouchableOpacity>
    );
  };

  return (
    <>
      <Stack.Screen options={{ headerShown: false }} />
      <View style={styles.container}>
        <InnerGlassHeader
          title="Blocked Users"
          onBackPress={() => {
            if (router.canGoBack()) {
              router.back();
            } else {
              router.replace("/(tabs)");
            }
          }}
        />

        {loading && blockedUsers.length === 0 ? (
          <View style={styles.emptyContainer}>
            <Text style={styles.loadingText}>Loading...</Text>
          </View>
        ) : blockedUsers.length === 0 ? (
          <View style={styles.emptyContainer}>
            <IconSymbol name="checkmark.circle.fill" size={64} color={theme.colors.textSecondary} />
            <Text style={styles.emptyText}>No blocked users</Text>
          </View>
        ) : (
          <FlatList
            data={blockedUsers}
            renderItem={renderBlockedUser}
            keyExtractor={item => item.blocked_user_id}
            contentContainerStyle={[styles.content, { paddingTop: insets.top + HEADER_CLEARANCE }]}
            showsVerticalScrollIndicator={false}
          />
        )}
      </View>
    </>
  );
}

// Tier badge styling — mirrors tierGateStyles in UserSearchModal so the badge
// reads identically across the Add-Friend and Blocked Users lists.
const tierBadgeStyles = StyleSheet.create({
  nameLine: {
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
});
