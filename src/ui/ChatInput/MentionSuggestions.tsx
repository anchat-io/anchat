import React from "react";
import { FlatList, Platform, Text, TouchableOpacity, View, StyleSheet } from "react-native";
import { UserAvatar } from "@/ui/UserAvatar";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { useTheme } from "@/ui/theme";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import { BlurView } from "expo-blur";
import type { User } from "@/db/types";
import { getTierColor } from "@/features/subscription";
import { subscriptionService } from "@/features/subscription/services/SubscriptionService";
import { peerDisplayName, verifiedHandle, knownPeerName } from "@/shared/formatters/userDisplay";
import { useVerifiedHandles } from "@/presentation/hooks/useVerifiedHandles";

// Helper to extract avatar info + NFT badge from user.
// The avatar key is the canonical `users.avatar_encryption_key` column. The seal beside a name is
// the server's word about the tier (the warm cache the chat's `user.tiers` resolution fills); nothing is read from the peer's local `preferences`.
const getUserPrefsInfo = (
  user: User,
): {
  encryptionKey?: string;
  isCustomAvatar: boolean;
  tierBadgeColor: string | null;
} => {
  const colKey = (user as { avatar_encryption_key?: string | null }).avatar_encryption_key;
  let tierBadgeColor: string | null = null;
  if (user.user_id) {
    const paid = subscriptionService.peekTier(user.user_id);
    if (paid === "PREMIUM" || paid === "VIP") tierBadgeColor = getTierColor(paid) ?? null;
  }
  const encryptionKey = colKey ?? undefined;
  const isCustomAvatar = !!user.profile_picture_url && !!colKey;
  return { encryptionKey, isCustomAvatar, tierBadgeColor };
};

const ITEM_HEIGHT = 54;
const MAX_VISIBLE_ITEMS = 3;
const MAX_HEIGHT = ITEM_HEIGHT * MAX_VISIBLE_ITEMS;

interface MentionSuggestionsProps {
  suggestions: User[];
  onSelect: (user: User) => void;
  visible: boolean;
}

export function MentionSuggestions({ suggestions, onSelect, visible }: MentionSuggestionsProps) {
  const { theme } = useTheme();
  const hasGlassSupport = isLiquidGlassAvailable();
  // The @handle under a name is drawn only once the server confirmed it.
  useVerifiedHandles(visible ? suggestions : []);

  if (!visible || suggestions.length === 0) return null;

  const renderItem = ({ item }: { item: User }) => {
    const prefsInfo = getUserPrefsInfo(item);
    return (
      <TouchableOpacity
        style={[styles.item, { height: ITEM_HEIGHT }]}
        onPress={() => onSelect(item)}
        activeOpacity={0.7}
      >
        <UserAvatar
          displayName={knownPeerName(item) ?? undefined}
          avatarUrl={item.profile_picture_url}
          size={32}
          userId={item.user_id}
          encryptionKey={prefsInfo.encryptionKey}
          isUserAvatar={prefsInfo.isCustomAvatar}
        />
        <View style={styles.textContainer}>
          <View style={styles.nameRow}>
            <Text style={[styles.displayName, { color: theme.colors.text }]}>
              {peerDisplayName(item)}
            </Text>
            {prefsInfo.tierBadgeColor && (
              <IconSymbol name="checkmark.seal.fill" size={14} color={prefsInfo.tierBadgeColor} />
            )}
          </View>
          {verifiedHandle(item) !== null && (
            <Text style={[styles.username, { color: theme.colors.textSecondary }]}>
              {verifiedHandle(item)}
            </Text>
          )}
        </View>
      </TouchableOpacity>
    );
  };

  const content = (
    <FlatList
      data={suggestions}
      renderItem={renderItem}
      keyExtractor={item => item.user_id || item.username}
      style={{ maxHeight: MAX_HEIGHT }}
      keyboardShouldPersistTaps="always"
      // ANDROID: without this the list never scrolls. This sits in an absolutely
      // positioned overlay inside the composer, which lives under a keyboard
      // avoiding view — and on Android a scrollable nested inside another
      // scrollable does not receive the drag unless it opts in; the outer one
      // consumes it. iOS has no such requirement, which is why the list scrolled
      // there and appeared simply broken here. Ignored on iOS.
      nestedScrollEnabled
      // The bar is the only hint that there is more below a full list, and with
      // maxHeight capping it there usually is. Hiding it left an overflowing list
      // looking like a complete one.
      showsVerticalScrollIndicator
    />
  );

  if (hasGlassSupport) {
    return (
      <GlassView
        style={styles.container}
        glassEffectStyle="regular"
        tintColor="dark"
        isInteractive={true}
      >
        {content}
      </GlassView>
    );
  }

  if (Platform.OS === "android") {
    return (
      <View style={[styles.container, { backgroundColor: "rgba(30, 30, 30, 0.95)" }]}>
        {content}
      </View>
    );
  }

  return (
    <BlurView intensity={80} tint="dark" style={styles.container}>
      {content}
    </BlurView>
  );
}

const styles = StyleSheet.create({
  container: {
    width: "100%",
    borderRadius: 20,
    overflow: "hidden",
    marginBottom: 8,
  },
  item: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 16,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: "rgba(255, 255, 255, 0.05)",
  },
  textContainer: {
    marginLeft: 12,
  },
  nameRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  displayName: {
    fontSize: 14,
    fontWeight: "600",
  },
  username: {
    fontSize: 12,
  },
});
