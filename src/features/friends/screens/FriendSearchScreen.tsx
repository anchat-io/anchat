/**
 * Add a friend by username.
 *
 * Add friend → Search opens this screen, the way QR code opens `/friend/qr`. Its
 * body is the search the Friends tab's modal shows (`UserSearchPanel`, the one
 * implementation), with the same people left out or shown as already related
 * (`useAddFriendSearchRule`) and
 * the same outcome of a selection (`useConversationCreation`): the chat with that
 * person if there is one, else the request screen. That screen REPLACES this one,
 * so back from it does not return to the search; back from here is the Add friend
 * choice that pushed it.
 */

import React, { useCallback, useMemo } from "react";
import { StyleSheet, View } from "react-native";
import { Stack } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";

import { useConversationsContext } from "@/contexts/ConversationsContext";
import { useAuthUser } from "@/shared/hooks";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { useTheme } from "@/ui/theme";
import { InnerGlassHeader } from "@/ui";
import { UserSearchPanel } from "../components/UserSearchPanel";
import { useAddFriendSearchRule } from "../hooks/useAddFriendSearchRule";
import { useConversationCreation } from "../hooks/useConversationCreation";
import { useFriendsFlow } from "../hooks/useFriendsFlow";

/** The floating header's height below the status bar (as on the QR screen). */
const HEADER_CLEARANCE = 72;

export default function FriendSearchScreen() {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useGuardedRouter();
  const { userId } = useAuthUser();

  const backToFriends = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace("/(tabs)/friends" as never);
  }, [router]);

  // The friends the tab lists (its own search never set here, so all of them).
  const { filteredSummaries } = useFriendsFlow({ userId: userId || undefined });
  const { excludeUserIds, relations } = useAddFriendSearchRule(userId, filteredSummaries);

  const { createConversation, refresh: refreshConversations } = useConversationsContext();
  const { isCreatingConversation, handleSelectUsers } = useConversationCreation(
    userId,
    createConversation,
    refreshConversations,
    "replace",
  );

  const styles = useMemo(
    () =>
      StyleSheet.create({
        container: {
          flex: 1,
          backgroundColor: theme.colors.background,
          paddingBottom: insets.bottom,
        },
        body: { flex: 1, paddingTop: insets.top + HEADER_CLEARANCE },
      }),
    [theme, insets.top, insets.bottom],
  );

  return (
    <View style={styles.container}>
      <Stack.Screen options={{ headerShown: false }} />
      {/* The pinned action button rides above the keyboard (on both platforms the
          app draws edge to edge, so the keyboard-controller's view, as in the chat). */}
      <KeyboardAvoidingView behavior="padding" style={styles.body}>
        <UserSearchPanel
          active
          autoFocus
          onSelectUsers={handleSelectUsers}
          excludeUserIds={excludeUserIds}
          relations={relations}
          isLoading={isCreatingConversation}
          maxSelection={1}
        />
      </KeyboardAvoidingView>
      <InnerGlassHeader title="Add friend by username" onBackPress={backToFriends} />
    </View>
  );
}
