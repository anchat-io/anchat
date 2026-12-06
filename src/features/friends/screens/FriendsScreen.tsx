/**
 * Friends Screen
 * Display individual conversations (no groups)
 * Refactored from anchat-ios FriendsTab
 */

import { ChatListContainer } from "@/features/chats/components/ChatListContainer";
import { NetworkStatusDrawer } from "@/features/chats/components/NetworkStatusDrawer";
import { useNetworkDrawer } from "@/features/chats/hooks/useNetworkDrawer";
import { useSwipeActions } from "@/features/chats/hooks/useSwipeActions";
import { useLocationContext } from "@/contexts/LocationContext";
import { useBlockedUsersContext } from "@/contexts/BlockedUsersContext";
import { useTheme } from "@/ui/theme";
import { GlassHeader } from "@/ui";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { useAuthUser } from "@/shared/hooks";
import { useCombinedRefreshOnFocus } from "@/shared/hooks/useRefreshOnFocus";
import { LinearGradient } from "expo-linear-gradient";
import React, { useCallback, useMemo, useState, useEffect, useRef } from "react";
import {
  Platform,
  View,
  Keyboard,
  TouchableWithoutFeedback,
  DeviceEventEmitter,
} from "react-native";
import { type PrivateTextInputRef } from "@/ui/PrivateTextInput";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { FloatingSearchBar } from "@/ui";
import { useFriendsFlow } from "../hooks/useFriendsFlow";
import { useNavigation } from "expo-router";
import { usePeerTrustBadges } from "@/presentation/hooks/usePeerTrustBadges";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { createStyles } from "./FriendsScreen.styles";

export default function FriendsScreen() {
  const { theme } = useTheme();
  const { userId } = useAuthUser();
  const insets = useSafeAreaInsets();
  const router = useGuardedRouter();
  const { locationText } = useLocationContext();
  const { isNetworkDrawerVisible, openNetworkDrawer, closeNetworkDrawer } = useNetworkDrawer();

  const styles = useMemo(() => createStyles(theme), [theme]);
  const [searchVisible, setSearchVisible] = useState(false);
  const searchRef = useRef<PrivateTextInputRef>(null);

  // OPTIMIZATION: Use shared context instead of creating new hook instance
  const { blockedUsers, blockedByUsers, refresh: refreshBlockedUsers } = useBlockedUsersContext();

  // Get friends list logic from hook
  const {
    filteredSummaries,
    loading,
    refreshing,
    handleFriendPress,
    handleRefresh,
    handleSilentRefresh,
    searchQuery,
    setSearchQuery,
    appliedSearchQuery,
  } = useFriendsFlow({
    userId: userId || undefined,
  });

  // Search bar / add-friend event listeners. GLOBAL DeviceEventEmitter events
  // from the tab bar — every mounted FriendsScreen registers one. When more than
  // one FriendsScreen is mounted (duplicate (tabs) from a `replace` bounce), an
  // unguarded listener fires on ALL of them, opening the Add Friend drawer on
  // each → duplicate modals on Android. Gate on `navigation.isFocused()`
  // so only the visible screen responds.
  const navigation = useNavigation();
  // Two ways to add someone: standing next to them, or finding
  // them by username — each a screen of its own, never an alert.
  // The header "+" and the empty state's button both open this chooser.
  const openAddFriend = useCallback(() => {
    router.push("/friend/add" as never);
  }, [router]);

  useEffect(() => {
    const searchSub = DeviceEventEmitter.addListener("friends:search", () => {
      if (!navigation.isFocused()) return;
      setSearchVisible(prev => {
        if (prev) {
          setSearchQuery("");
          searchRef.current?.blur();
        } else {
          setTimeout(() => searchRef.current?.focus(), 150);
        }
        return !prev;
      });
    });
    const addFriendSub = DeviceEventEmitter.addListener("friends:addFriend", () => {
      if (!navigation.isFocused()) return;
      openAddFriend();
    });
    return () => {
      searchSub.remove();
      addFriendSub.remove();
    };
  }, [setSearchQuery, navigation, openAddFriend]);

  // Get swipe actions for friend items
  const { handleMute, handleUnmute, handleBlock, handleDelete } = useSwipeActions({
    userId: userId || "",
    onActionComplete: handleRefresh,
  });

  // OPTIMIZATION: Combined refresh on focus - reduces 2 useEffect hooks to 1
  useCombinedRefreshOnFocus([
    { fn: handleSilentRefresh, staleMs: 7000 }, // Friends list (no loading UI)
    { fn: refreshBlockedUsers, staleMs: 5000 }, // Blocked users (PubSub handles real-time)
  ]);

  const handleDismissKeyboard = () => {
    Keyboard.dismiss();
  };

  // No requests row here: it is on Chats only, and the Requests
  // page (the plus menu's entry) is the one place for every kind of request.

  // Hide blocked users (both directions) from the friends list — a blocked user
  // must not see the person who blocked them, and a blocker shouldn't see the
  // user they blocked. Mirror of the chats-list block filter.
  const visibleSummaries = useMemo(() => {
    if (blockedUsers.length === 0 && blockedByUsers.length === 0) return filteredSummaries;
    const hidden = new Set<string>();
    blockedUsers.forEach(u => u.blocked_user_id && hidden.add(u.blocked_user_id));
    blockedByUsers.forEach(u => u.blocker_user_id && hidden.add(u.blocker_user_id));
    return filteredSummaries.filter(s => {
      const otherId = s.otherUser?.user_id;
      return !(otherId && hidden.has(otherId));
    });
  }, [filteredSummaries, blockedUsers, blockedByUsers]);

  // Badges for exactly the rows on screen. One batched read per table rather
  // than a query per row — see usePeerTrustBadges.
  const visiblePeerIds = useMemo(
    () =>
      visibleSummaries
        .map(s => s.otherUser?.user_id)
        .filter((id): id is string => typeof id === "string"),
    [visibleSummaries],
  );
  const trustBadges = usePeerTrustBadges(visiblePeerIds);

  return (
    <TouchableWithoutFeedback onPress={handleDismissKeyboard} accessible={false}>
      <View style={styles.container}>
        <ChatListContainer
          summaries={visibleSummaries}
          loading={loading}
          refreshing={refreshing}
          onChatPress={handleFriendPress}
          onRefresh={handleRefresh}
          hideMessagePreview={true}
          showFriendStatus={true}
          trustBadges={trustBadges}
          emptyStateText="No friends yet"
          emptyStateIcon={
            <IconSymbol name="person.2.fill" size={34} color={theme.colors.primary} />
          }
          emptyStateSubtitle="Add a friend to start a private, encrypted conversation."
          // The same chooser as the header "+": standing next to them (QR code) or
          // finding them by username — never the search alone (it has no QR).
          emptyStateAction={{ label: "Add friend", onPress: openAddFriend }}
          searchQuery={appliedSearchQuery}
          enableSwipeActions={true}
          onMute={handleMute}
          onUnmute={handleUnmute}
          onBlock={handleBlock}
          onDelete={handleDelete}
          onAvatarPress={handleFriendPress}
          // Inset-aware top gap so the first row clears the floating GlassHeader
          // (whose height = insets.top + content) on every device. A flat 110
          // only worked where insets.top ≈ 40 (110 = 40 + 70); on a large
          // status-bar / cutout (e.g. GrapheneOS Pixel 10) the header grew but
          // the list didn't, so the first friend slid under the title. Mirrors
          // ChatsScreen's `insets.top + 70`.
          contentPaddingTop={insets.top + 70}
        />

        {/* Shadow backdrop from top */}
        <LinearGradient
          colors={["rgba(0, 0, 0, 0.75)", "rgba(0, 0, 0, 0.45)", "transparent"]}
          locations={[0, 0.4, 1]}
          style={
            Platform.OS === "android" ? styles.headerBackdropAndroid : styles.headerBackdropIos
          }
          pointerEvents="none"
        />

        {/* Shadow backdrop from bottom */}
        <LinearGradient
          colors={["transparent", "rgba(0, 0, 0, 0.45)", "rgba(0, 0, 0, 0.75)"]}
          locations={[0, 0.4, 1]}
          style={
            Platform.OS === "android" ? styles.footerBackdropAndroid : styles.footerBackdropIos
          }
          pointerEvents="none"
        />

        {/* Floating Header - content scrolls behind */}
        <GlassHeader
          title="Friends"
          showLocationStatus={true}
          locationText={locationText}
          onLocationPress={openNetworkDrawer}
          floating={true}
        />

        {/* Network Status Drawer */}
        <NetworkStatusDrawer
          visible={isNetworkDrawerVisible}
          onClose={closeNetworkDrawer}
          location={locationText}
        />

        {/* Search bar — shared, keyboard-sticky overlay */}
        <FloatingSearchBar
          visible={searchVisible}
          value={searchQuery}
          onChangeText={setSearchQuery}
          inputRef={searchRef}
          onClose={() => {
            setSearchQuery("");
            setSearchVisible(false);
            searchRef.current?.blur();
          }}
        />
      </View>
    </TouchableWithoutFeedback>
  );
}
