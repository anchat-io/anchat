/**
 * Tab Layout
 */

import { Tabs, TabList, TabTrigger, TabSlot } from "expo-router/ui";
import { usePathname } from "expo-router";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { GlassView } from "expo-glass-effect";
import { hasLiquidGlass } from "@/shared/hooks/useLiquidGlass";
import { BlurView } from "expo-blur";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTheme } from "@/ui/theme";
import {
  Pressable,
  StyleSheet,
  Platform,
  View,
  LayoutChangeEvent,
  DeviceEventEmitter,
} from "react-native";
import React, { useState, useCallback, useMemo } from "react";
import * as Haptics from "expo-haptics";
import Animated, { useSharedValue, useAnimatedStyle, withTiming } from "react-native-reanimated";
import { IconSymbol } from "@/ui/IconSymbol";
import { UniversalActionButton, ScreenKey, ScreenActions } from "@/ui/UniversalActionButton";
import {
  balancesVisibilityStore,
  useBalancesHidden,
} from "@/features/wallet/state/balancesVisibilityStore";
import { currencyStore, useCurrency } from "@/features/wallet/state/currencyStore";
import { useEurRateUnavailable } from "@/features/wallet/state/eurRateStore";
import { useMissedCallsUnseen } from "@/features/calls/hooks/useMissedCallsUnseen";
import { useMessageRequestsContext } from "@/contexts/MessageRequestsContext";
import { requestsAction, requestsEntryOf } from "@/features/chats/requestsEntry";
import { noticesAction } from "@/features/notices/noticesEntry";
import { useNotices } from "@/presentation/hooks/useNotices";
import { useAuthUser } from "@/shared/hooks";

// Tab configuration
const TAB_CONFIG = [
  { name: "friends", href: "/friends", icon: "person.2", label: "Friends" },
  { name: "index", href: "/", icon: "message", label: "Chats" },
  { name: "calls", href: "/calls", icon: "phone", label: "Calls" },
  { name: "wallet", href: "/wallet", icon: "creditcard", label: "Wallet" },
  { name: "settings", href: "/settings", icon: "gearshape", label: "Settings" },
] as const;

// Tab button component (for non-native platforms)
const TabButton = ({
  tab,
  isActive,
  onPress,
  onLayout,
  primaryColor,
  defaultColor,
  showBadge = false,
}: {
  tab: (typeof TAB_CONFIG)[number];
  isActive: boolean;
  onPress: () => void;
  onLayout: (e: LayoutChangeEvent) => void;
  primaryColor: string;
  defaultColor: string;
  showBadge?: boolean;
}) => {
  const iconName = isActive ? `${tab.icon}.fill` : tab.icon;

  return (
    <Pressable style={styles.tabButton} onPress={onPress} onLayout={onLayout}>
      <View>
        <IconSymbol
          name={iconName as any}
          size={28}
          color={isActive ? primaryColor : defaultColor}
        />
        {showBadge && <View style={styles.badgeDot} />}
      </View>
    </Pressable>
  );
};

// Tab Bar component - uses GlassView on iOS 26, BlurView on older iOS, solid on Android
const TabBar = ({ currentIndex }: { currentIndex: number }) => {
  const { theme } = useTheme();
  const router = useGuardedRouter();
  const hasGlassSupport = hasLiquidGlass();
  // Red dot on the Calls tab when there's an unseen missed incoming call.
  const { hasUnseen: hasMissedCalls } = useMissedCallsUnseen();

  // Tab layouts for pill positioning
  const [tabLayouts, setTabLayouts] = useState<{ x: number; width: number }[]>([]);

  // Animated pill position
  const pillX = useSharedValue(0);
  const pillWidth = useSharedValue(70);

  // Position the pill: SNAP (no animation) the first time the active tab
  // reports a layout, animate on every subsequent change. Shared-value writes
  // belong in an effect — writing them inside the setTabLayouts updater ran
  // during React's render phase, which Reanimated strict mode forbids and dev
  // double-invocation surfaced as duplicate warnings.
  const hasPositionedPill = React.useRef(false);
  React.useEffect(() => {
    const layout = tabLayouts[currentIndex];
    if (!layout) return;
    if (!hasPositionedPill.current) {
      hasPositionedPill.current = true;
      pillX.value = layout.x;
      pillWidth.value = layout.width;
      return;
    }
    pillX.value = withTiming(layout.x, { duration: 250 });
    pillWidth.value = withTiming(layout.width, { duration: 250 });
  }, [currentIndex, tabLayouts, pillX, pillWidth]);

  const handleTabLayout = useCallback((index: number, event: LayoutChangeEvent) => {
    const { x, width } = event.nativeEvent.layout;
    // Pure state update — no side effects in the updater (React renders it).
    setTabLayouts(prev => {
      const existing = prev[index];
      if (existing && existing.x === x && existing.width === width) return prev;
      const newLayouts = [...prev];
      newLayouts[index] = { x, width };
      return newLayouts;
    });
  }, []);

  const handleTabPress = useCallback(
    (index: number) => {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      const tab = TAB_CONFIG[index];
      router.push(tab.href as any);
    },
    [router],
  );

  const pillStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: pillX.value }],
    width: pillWidth.value,
  }));

  const tabBarContent = (
    <>
      <Animated.View style={[styles.pill, styles.pillFallback, pillStyle]} />
      {TAB_CONFIG.map((tab, index) => (
        <TabButton
          key={tab.name}
          tab={tab}
          isActive={currentIndex === index}
          onPress={() => handleTabPress(index)}
          onLayout={e => handleTabLayout(index, e)}
          primaryColor={theme.colors.primary}
          defaultColor={hasGlassSupport ? "#fff" : theme.colors.textSecondary}
          showBadge={tab.name === "calls" && hasMissedCalls}
        />
      ))}
    </>
  );

  // iOS 26 - GlassView
  if (Platform.OS === "ios" && hasGlassSupport) {
    return (
      <GlassView style={styles.tabBar} glassEffectStyle="regular">
        {tabBarContent}
      </GlassView>
    );
  }

  // iOS older versions - blur
  if (Platform.OS === "ios") {
    return (
      <BlurView style={styles.tabBar} intensity={80} tint="dark">
        {tabBarContent}
      </BlurView>
    );
  }

  // Android - solid dark
  return <View style={[styles.tabBar, styles.tabBarAndroid]}>{tabBarContent}</View>;
};

export default function TabLayout() {
  useTheme(); // Ensure theme is available
  const pathname = usePathname();
  const insets = useSafeAreaInsets();
  const hasGlassSupport = hasLiquidGlass();
  // Read the store, do not mirror it. This was a local `useState("usd")` fed by
  // a `wallet:currencyChanged` event, which only ever arrived if a wallet screen
  // happened to be mounted to send it — so on a cold start with EUR persisted,
  // the menu offered "Euro" while the wallet was already showing euros, and
  // tapping it switched to dollars: the label promised the opposite of what the
  // action did. Subscribing to the store makes the label correct by definition,
  // including at hydration.
  const walletCurrency = useCurrency();
  // EUR chosen but the rate unknown: the wallet shows dollars, and this is where
  // the person is told why instead of seeing the choice ignored.
  const eurRateUnavailable = useEurRateUnavailable();
  const balancesHidden = useBalancesHidden();
  const router = useGuardedRouter();
  // The received requests the user has not seen, live from the shared context: the plus button's badge and its "Requests" entry
  // follow the same emit as the lists do, with no store and no poll of their
  // own, and the count is `requestsEntryOf`'s, the same answer the Chats row
  // reads. Opening the Requests page clears it.
  const { receivedKeys, seenKeys, dismissedKeys, recordsListed } = useMessageRequestsContext();
  const { unseen: requestsWaiting } = requestsEntryOf({
    receivedKeys,
    seenKeys,
    dismissedKeys,
    inFolder: false,
    recordsListed,
  });

  // The notices the user has not seen: the badge of the "Notices"
  // entry, derived locally from the subscription and the seen set.
  const { userId } = useAuthUser();
  const { unread: noticesUnread } = useNotices(userId || "");

  const getActiveScreen = (): ScreenKey => {
    if (pathname.includes("friends")) return "friends";
    if (pathname.includes("calls")) return "calls";
    if (pathname.includes("wallet")) return "wallet";
    if (pathname.includes("settings")) return "settings";
    return "chats";
  };

  const getCurrentTabIndex = (): number => {
    if (pathname.includes("friends")) return 0;
    if (pathname.includes("calls")) return 2;
    if (pathname.includes("wallet")) return 3;
    if (pathname.includes("settings")) return 4;
    return 1;
  };

  const screenActions: ScreenActions = useMemo<ScreenActions>(
    () => ({
      chats: [
        {
          id: "search",
          label: "Search",
          icon: "magnifyingglass",
          onPress: () => DeviceEventEmitter.emit("chats:search"),
        },
        // Directly under Search - the informational notices: informational news about the account, with the unread count as badge.
        noticesAction(noticesUnread, () => router.push("/notices")),
        // Always listed, never hidden on FREE: the screen answers with
        // the upgrade prompt, which is the pattern the other five gated entry
        // points already use. Hiding it would make the feature invisible to
        // exactly the people who might pay for it.
        {
          id: "create-folder",
          label: "New Folder",
          icon: "folder",
          onPress: () => DeviceEventEmitter.emit("chats:createFolder"),
        },
        {
          id: "create-group",
          label: "Create Group",
          icon: "person.2.badge.plus",
          onPress: () => DeviceEventEmitter.emit("chats:createGroup"),
        },
        {
          id: "public-groups",
          label: "Public Groups",
          icon: "person.2.fill",
          onPress: () => DeviceEventEmitter.emit("chats:publicGroups"),
        },
        // No "Requests" entry on Chats: the Requests
        // row on the Chats list is the way in there. Friends keeps the entry,
        // and with it the plus badge.
      ],
      friends: [
        {
          id: "search",
          label: "Search",
          icon: "magnifyingglass",
          onPress: () => DeviceEventEmitter.emit("friends:search"),
        },
        // Above Add Friend.
        requestsAction(requestsWaiting, () => router.push("/message-requests")),
        {
          id: "add-friend",
          label: "Add Friend",
          icon: "person.badge.plus",
          onPress: () => DeviceEventEmitter.emit("friends:addFriend"),
        },
      ],
      calls: [
        {
          id: "search",
          label: "Search",
          icon: "magnifyingglass",
          onPress: () => DeviceEventEmitter.emit("calls:search"),
        },
        {
          id: "delete-all",
          label: "Delete All",
          icon: "trash",
          onPress: () => DeviceEventEmitter.emit("calls:deleteAll"),
        },
      ],
      wallet: [
        {
          id: "toggle-currency",
          label:
            walletCurrency === "usd"
              ? "Euro"
              : eurRateUnavailable
                ? "Dollar (EUR rate unavailable)"
                : "Dollar",
          icon: walletCurrency === "usd" ? "eurosign.circle" : "dollarsign.circle",
          // Toggle the store directly. Emitting an event instead meant EVERY
          // mounted useWalletFlow toggled it, so with the wallet tab and a token
          // route both alive the currency flipped twice and never changed.
          onPress: () => currencyStore.toggle(),
        },
        {
          id: "toggle-balances",
          label: balancesHidden ? "Show Balances" : "Hide Balances",
          icon: balancesHidden ? "eye.fill" : "eye.slash.fill",
          onPress: () => {
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
            balancesVisibilityStore.toggle();
          },
        },
        {
          id: "manage-tokens",
          label: "Manage Tokens",
          icon: "gearshape.fill",
          onPress: () => DeviceEventEmitter.emit("wallet:manageTokens"),
        },
      ],
      settings: [
        {
          id: "edit-username",
          label: "Edit Username",
          icon: "at",
          onPress: () => DeviceEventEmitter.emit("settings:showUsernameEditor"),
        },
        {
          id: "edit-name",
          label: "Edit Name",
          icon: "pencil",
          onPress: () => DeviceEventEmitter.emit("settings:showNameEditor"),
        },
        {
          id: "edit-avatar",
          label: "Edit Avatar",
          icon: "person.crop.circle",
          onPress: () => DeviceEventEmitter.emit("settings:editAvatar"),
        },
        {
          id: "edit-bio",
          label: "Edit Bio",
          icon: "doc.text",
          onPress: () => DeviceEventEmitter.emit("settings:editBio"),
        },
      ],
    }),
    [walletCurrency, eurRateUnavailable, balancesHidden, requestsWaiting, noticesUnread, router],
  );

  return (
    <View style={{ flex: 1 }}>
      {/* Screen content */}
      <Tabs>
        <TabSlot />
        <TabList style={{ display: "none" }}>
          <TabTrigger name="friends" href="/friends" />
          <TabTrigger name="index" href="/" />
          <TabTrigger name="calls" href="/calls" />
          <TabTrigger name="wallet" href="/wallet" />
          <TabTrigger name="settings" href="/settings" />
        </TabList>
      </Tabs>

      {/* Floating bottom bar - Tab bar LEFT, FAB RIGHT */}
      <View
        style={[
          styles.bottomBar,
          { bottom: insets.bottom + (hasGlassSupport ? -6 : Platform.OS === "android" ? 8 : -2) },
        ]}
      >
        <TabBar currentIndex={getCurrentTabIndex()} />

        <UniversalActionButton
          activeScreen={getActiveScreen()}
          actions={screenActions}
          inline={true}
          liquidGlass={hasGlassSupport}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  bottomBar: {
    position: "absolute",
    left: 12,
    right: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  nativeTabBar: {
    flex: 1,
    height: 56,
    borderRadius: 28,
  },
  tabBar: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    borderRadius: 30,
    paddingVertical: 6,
    paddingHorizontal: 6,
    overflow: "hidden",
  },
  tabBarAndroid: {
    backgroundColor: "rgba(25, 25, 25, 0.95)",
    elevation: 8,
  },
  pill: {
    position: "absolute",
    top: 6,
    bottom: 6,
    borderRadius: 24,
  },
  pillFallback: {
    backgroundColor: "rgba(255, 255, 255, 0.12)",
  },
  tabButton: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 10,
    zIndex: 1,
  },
  badgeDot: {
    position: "absolute",
    top: -2,
    right: -4,
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: "#EF4444",
  },
});
