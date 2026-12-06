/**
 * Add friend: QR code or Search.
 *
 * The two ways to add someone are a screen of their own, never an alert: in
 * person, by a QR code one of you scans (`/friend/qr` — a friend made this way is
 * also VERIFIED on both phones), or by username (`/friend/search`,
 * the Friends tab's search on a screen of its own: one search, `UserSearchPanel`).
 */

import React, { useCallback, useMemo } from "react";
import { ScrollView, Text, TouchableOpacity, View } from "react-native";
import { Stack } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { useTheme } from "@/ui/theme";
import { InnerGlassHeader } from "@/ui";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { createStyles } from "./FriendQrScreen.styles";

const HEADER_CLEARANCE = 72;

export default function AddFriendChoiceScreen() {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useGuardedRouter();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const backToFriends = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace("/(tabs)/friends" as never);
  }, [router]);

  // Both are pushed over this choice: back from either returns to it (owner).
  const chooseQr = useCallback(() => router.push("/friend/qr" as never), [router]);
  const chooseSearch = useCallback(() => router.push("/friend/search" as never), [router]);

  return (
    <View style={styles.container}>
      <Stack.Screen options={{ headerShown: false }} />
      <InnerGlassHeader title="Add friend" onBackPress={backToFriends} />
      <ScrollView
        contentContainerStyle={[styles.content, { paddingTop: insets.top + HEADER_CLEARANCE }]}
      >
        <Text style={styles.intro}>How do you want to add them?</Text>

        <TouchableOpacity
          style={styles.choice}
          accessibilityRole="button"
          accessibilityLabel="QR code"
          onPress={chooseQr}
        >
          <View style={styles.choiceIcon}>
            <IconSymbol name="qrcode" size={34} color={theme.colors.primary} />
          </View>
          <View style={styles.choiceText}>
            <Text style={styles.choiceTitle}>QR code</Text>
            <Text style={styles.choiceBody}>
              In person: scan your friend's code or show yours. You are verified to each other at
              once.
            </Text>
          </View>
        </TouchableOpacity>

        <TouchableOpacity
          style={styles.choice}
          accessibilityRole="button"
          accessibilityLabel="Search"
          onPress={chooseSearch}
        >
          <View style={styles.choiceIcon}>
            <IconSymbol name="magnifyingglass" size={34} color={theme.colors.primary} />
          </View>
          <View style={styles.choiceText}>
            <Text style={styles.choiceTitle}>Search</Text>
            <Text style={styles.choiceBody}>
              From anywhere: type their exact username, or the invite code they shared with you.
            </Text>
          </View>
        </TouchableOpacity>
      </ScrollView>
    </View>
  );
}
