/**
 * Blocked Groups Screen
 * Shows list of blocked groups and allows unblocking
 */

import React, { useMemo, useCallback } from "react";
import { View, Text, FlatList, TouchableOpacity } from "react-native";
import { showAlert } from "@/shared/alert";
import { Stack } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { useTheme } from "@/ui/theme";
import { CardWrapper, UserAvatar, InnerGlassHeader } from "@/ui";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { useAuthUser } from "@/shared/hooks";
import { useBlockedGroupsQuery } from "@/presentation/hooks";
import type { BlockedGroupListItem } from "@/data/repositories/BlockRepository";
import { unblockGroup as unblockGroupUseCase } from "@/core/use-cases/blocks";
import { groupFlowsOf } from "@/core/use-cases/groups/groupFlowsRuntime";
import {
  isPrivateGroupBlocked,
  unblockPrivateGroup,
} from "@/core/use-cases/groups/privateGroupFlows";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { blockedGroupTitle } from "@/shared/errorMessages";
import { createStyles } from "./BlockedGroupsScreen.styles";

// Clears the absolute InnerGlassHeader (top:0) so the first list row doesn't
// render under it. paddingTop = insets.top + this, applied once (the style
// sheet holds no top padding of its own); mirrors the seed screens. The list
// scrolls: every row past the screen has to be reachable to be unblocked.
const HEADER_CLEARANCE = 72;

export default function BlockedGroupsScreen() {
  const router = useGuardedRouter();
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const { userId } = useAuthUser();
  const styles = useMemo(() => createStyles(theme), [theme]);

  // Reactive read — re-runs when blocked_changed:<userId> fires.
  // `null` until the first read resolves: "not read yet" and "no blocked groups"
  // are two facts.
  const blockedGroupsRead = useBlockedGroupsQuery(userId ?? null);
  const loading = blockedGroupsRead === null;
  const blockedGroups = blockedGroupsRead ?? [];

  const unblockGroup = useCallback(
    async (conversationId: string) => {
      if (!userId) return;
      const infra = getLocalFirstInfra();
      // A private group's block is this account's own record, never the server's: lifted
      // there, or the next invitation stays "blocked" for good.
      // MUTATION: the public groups' path for a private group — the block is never lifted.
      const flows = groupFlowsOf();
      if (await isPrivateGroupBlocked(flows, conversationId)) {
        await unblockPrivateGroup(flows, { conversationId });
        return;
      }
      await unblockGroupUseCase(
        { userId, conversationId },
        { db: infra.db, blockRepo: infra.blockRepo, outbox: infra.outboxRepo },
      );
    },
    [userId],
  );

  const handleUnblock = (conversationId: string, groupName?: string) => {
    showAlert(
      "Unblock Group",
      `Are you sure you want to unblock ${blockedGroupTitle(groupName)}? You will be able to be added to it again.`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Unblock",
          style: "destructive",
          onPress: async () => {
            try {
              await unblockGroup(conversationId);
              showAlert("Success", "Group has been unblocked");
            } catch (error) {
              console.error("[BlockedGroups] Error unblocking group:", error);
              showAlert("Error", "Failed to unblock group");
            }
          },
        },
      ],
    );
  };

  // Format blocked_at as dd/MM/yyyy. RN's Intl is limited and
  // `toLocaleDateString()` with no locale arg falls back to en-US, so format
  // manually to avoid 5/18/2026 on European-style displays.
  const formatDate = (dateString: string) => {
    const date = new Date(dateString);
    if (isNaN(date.getTime())) return "";
    const dd = String(date.getDate()).padStart(2, "0");
    const mm = String(date.getMonth() + 1).padStart(2, "0");
    const yyyy = date.getFullYear();
    return `${dd}/${mm}/${yyyy}`;
  };

  const renderBlockedGroup = ({ item }: { item: BlockedGroupListItem }) => (
    <CardWrapper style={styles.groupCard}>
      <View style={styles.groupContent}>
        <UserAvatar
          displayName={item.name || "Group"}
          avatarUrl={item.avatar_url ?? item.public_avatar_cid ?? undefined}
          size={48}
          isGroupAvatar
        />
        <View style={styles.groupInfo}>
          <Text style={styles.groupName} numberOfLines={1}>
            {blockedGroupTitle(item.name)}
          </Text>
          {item.description && (
            <Text style={styles.groupDescription} numberOfLines={1}>
              {item.description}
            </Text>
          )}
          <Text style={styles.blockedAt}>Blocked {formatDate(item.blocked_at)}</Text>
        </View>
        <TouchableOpacity
          style={styles.unblockButton}
          onPress={() => handleUnblock(item.conversation_id, item.name ?? undefined)}
        >
          <Text style={styles.unblockButtonText}>Unblock</Text>
        </TouchableOpacity>
      </View>
    </CardWrapper>
  );

  return (
    <>
      <Stack.Screen options={{ headerShown: false }} />
      <View style={styles.container}>
        <InnerGlassHeader
          title="Blocked Groups"
          onBackPress={() => {
            if (router.canGoBack()) {
              router.back();
            } else {
              router.replace("/(tabs)");
            }
          }}
        />

        {loading && blockedGroups.length === 0 ? (
          <View style={styles.emptyContainer}>
            <Text style={styles.loadingText}>Loading...</Text>
          </View>
        ) : blockedGroups.length === 0 ? (
          <View style={styles.emptyContainer}>
            <IconSymbol name="checkmark.circle.fill" size={64} color={theme.colors.textSecondary} />
            <Text style={styles.emptyText}>No blocked groups</Text>
          </View>
        ) : (
          <FlatList
            data={blockedGroups}
            renderItem={renderBlockedGroup}
            keyExtractor={item => item.conversation_id}
            contentContainerStyle={[styles.content, { paddingTop: insets.top + HEADER_CLEARANCE }]}
            showsVerticalScrollIndicator={false}
          />
        )}
      </View>
    </>
  );
}
