/**
 * Chats Screen
 * Main screen for displaying user conversations
 * Refactored from anchat-ios ChatTab
 */

import { useLocationContext } from "@/contexts/LocationContext";
import { useMessageRequestsContext } from "@/contexts/MessageRequestsContext";
import { logger } from "@/infrastructure/logger";
import { NewGroupMemberPicker } from "@/features/chats/components/NewGroupMemberPicker";
import { useConversationCreation } from "@/features/friends/hooks/useConversationCreation";
import { useConversationsContext } from "@/contexts/ConversationsContext";
import { useBlockedUsersContext } from "@/contexts/BlockedUsersContext";
import type { ConversationSummary } from "@/presentation/hooks/useSummaries";
import { useTheme } from "@/ui/theme";
import { TransferOwnershipModal } from "@/features/profile/components";
import { useGroupExitFlow } from "@/features/groups/hooks/useGroupExitFlow";
import { GlassHeader, LoadingSpinner, PullToRefresh } from "@/ui";
import { LongPressChatRow } from "@/ui/LongPressChatRow";
import {
  FolderStrip,
  FOLDER_STRIP_HEIGHT,
  FOLDER_STRIP_GAP,
  FOLDER_STRIP_GAP_NON_GLASS,
  FOLDER_STRIP_LIST_SLACK,
} from "../components/FolderStrip";
import { FolderNameModal } from "../components/FolderStrip/FolderNameModal";
import { FolderPickerModal } from "../components/FolderStrip/FolderPickerModal";
import { FolderAddModal } from "../components/FolderStrip/FolderAddModal";
import { FolderReorderModal } from "../components/FolderStrip/FolderReorderModal";
import { humanizeError, formatUserError } from "@/shared/errorMessages";
import { byLastMessageDesc } from "@/shared/chatListOrder";
import { useConversationFolders } from "@/presentation/hooks/useConversationFolders";
import {
  UpgradeRequiredModal,
  type UpgradeReason,
} from "@/features/subscription/components/UpgradeRequiredModal";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { useAuthUser, useLiquidGlass } from "@/shared/hooks";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { useCombinedRefreshOnFocus } from "@/shared/hooks/useRefreshOnFocus";
import { BlurTargetView, BlurView } from "expo-blur";
import { LinearGradient } from "expo-linear-gradient";
import * as React from "react";
import { useMemo, useState, useCallback, useEffect, useRef } from "react";
import { useFocusEffect, useNavigation } from "expo-router";
import {
  Platform,
  View,
  Text,
  ListRenderItem,
  DeviceEventEmitter,
  InteractionManager,
  useWindowDimensions,
  type LayoutChangeEvent,
} from "react-native";
import Animated, { useAnimatedScrollHandler, useSharedValue } from "react-native-reanimated";
import { Pressable } from "@/ui/motion";
import { edgeBox, edgeScrollY, rowCenters } from "../listEdge";
import { whenChanged } from "../logWhenChanged";
import { ListEdgeContext, type ListEdge } from "../hooks/useListEdge";
import { type PrivateTextInputRef } from "@/ui/PrivateTextInput";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { FloatingSearchBar, SearchNoResults } from "@/ui";
import { ChatListItem } from "../components/ChatListItem";
import { usePresenceOfVisibleChats } from "@/presentation/hooks/usePresenceOfVisibleChats";
import { CreateGroupModal } from "../components/CreateGroupModal";
import { PublicGroupsModal } from "../components/PublicGroupsModal";
import { GroupChatsSection } from "../components/GroupChatsSection";
import { RequestsRow } from "../components/RequestsRow";
import { NetworkStatusDrawer } from "../components/NetworkStatusDrawer";
import { ExpiryBanner } from "@/features/subscription/components/ExpiryBanner";
import { showsExpiryBanner } from "../listHeaderBanners";
import { NoticeBanner } from "@/features/notices/components/NoticeBanner";
import { OwnHandoverNotice } from "@/features/deviceAdmission/components/OwnHandoverNotice";
import { useOwnHandover } from "@/presentation/hooks/useOwnHandover";
import { bannerNoticesOf } from "@/features/notices/notices";
import { useNotices } from "@/presentation/hooks/useNotices";
import { useAccountSuspension } from "@/presentation/hooks/useAccountSuspension";
import { SuspensionBanner } from "@/features/reports/components/SuspensionBanner";
import { requestCountsOf, requestsEntryOf } from "../requestsEntry";
import {
  useSubscription,
  canCreatePrivateGroup,
  subscriptionService,
  canUseFolders,
} from "@/features/subscription";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { showAlert } from "@/shared/alert";
import { useChatListFlow } from "../hooks/useChatListFlow";
import { useNetworkDrawer } from "../hooks/useNetworkDrawer";
import { useSwipeActions } from "../hooks/useSwipeActions";
import { createStyles } from "./ChatsScreen.styles";
import { bottomChromeInsetFor } from "./bottomChromeInset";
import { knownPeerName } from "@/shared/formatters/userDisplay";

/**
 * Height of the pinned-orbs block inside the floating stack — avatar, name and
 * the section's own vertical padding.
 *
 * It was carried as two numbers (183 iOS / 188 Android) that already had the
 * content offset (48 / 53) folded into them; both differences are this same
 * 135, so the platform split was never about the orbs at all.
 */
const ORBS_BLOCK_HEIGHT = 135;

/**
 * Space above the pinned orbs — the gap between them and whatever is directly
 * over them in the floating stack.
 *
 * Two values, because the orbs' own ScrollView already centres a ~100pt orb
 * inside its 120pt minHeight and so contributes 10pt of visible gap before any
 * padding at all. Under the header that slack is invisible in a 16pt gap; under
 * the folder chips it is most of one, so the padding drops to 2 and the visible
 * gap below the chips comes out at 12 — the same 12 the chips have above them.
 */
/**
 * A little frost below the folder chips when there are no pinned orbs.
 *
 * With orbs the backdrop runs past the strip to cover them, so the chips never
 * sit on its edge. Without them the frost ended exactly at the chips' bottom,
 * which reads as a cut rather than a fade — the strip looked stuck to the seam.
 * Small on purpose: enough to let the chips sit ON the material instead of at
 * the end of it.
 *
 * It is added TWICE, and both are needed. The backdrop is absolutely positioned,
 * so it does not make its container any taller; the container measures its
 * content, which stops at the chips. iOS draws a child past its parent's bounds,
 * Android clips it — so height alone moved the frost on iOS and did nothing on
 * Android. The padding grows the container to match, which is what the container
 * should have been all along: as tall as what it draws.
 */
const FOLDER_STRIP_BACKDROP_TAIL = 8;

const ORBS_TOP_SPACING = 16;
const ORBS_TOP_SPACING_WITH_STRIP = 2;

/**
 * Extra room between the pinned orbs and the first row of the list, Android
 * only.
 *
 * The header content is taller on Android — a 53/48 split the orbs' own top
 * padding carries — while the list's padding below was one number for both
 * platforms, so the first row ended up that much closer to whatever sits above
 * it than on the same screen in iOS. This is that difference plus the breathing
 * room the gap was tuned to have: on iOS with Liquid Glass it already reads
 * right, and that is the version being matched.
 *
 * Applied with pinned orbs AND without them. The gap is against the header in
 * the second case rather than against the orbs, but it is the same 53/48 that
 * closed it, so leaving that case out would have fixed the screen only for
 * people who pin.
 */
const ORBS_LIST_GAP_ANDROID = 8;

/**
 * How much closer the first row sits to the pinned orbs when there is no folder
 * strip.
 *
 * With a strip, the list's padding already comes back by FOLDER_STRIP_LIST_SLACK
 * so the first row starts just under the chips rather than a header's worth of
 * empty space below them. Without one, nothing pulled it back, and the orbs —
 * which are what the row actually sits under in BOTH cases — ended up with that
 * much more space beneath them. Same value, because the point is that the two
 * layouts read the same, not that two numbers happen to agree.
 */
const ORBS_LIST_SLACK = FOLDER_STRIP_LIST_SLACK;

// Per-row memo wrapper. The FlatList renderItem in ChatsScreen used to inline
// 7 arrow-function closures per row (onMute/onUnmute/onBlock/onDelete/onPin/
// onUnpin/onPress) to bind conversationId. Every parent render rebuilt all of
// those, defeating React.memo on LongPressChatRow + ChatListItem. This
// wrapper takes base handlers that already accept conversationId and binds
// them once per ChatRow render — memo shallow-compares item + 7 stable base
// handler refs and skips the row when nothing actually changed.
interface ChatRowProps {
  item: ConversationSummary;
  onMute: (conversationId: string) => void;
  onUnmute: (conversationId: string) => void;
  onBlock: (userId: string) => void;
  onDelete: (conversationId: string, isGroup: boolean) => void;
  onPin: (conversationId: string) => void;
  onUnpin: (conversationId: string) => void;
  onChatPress: (item: ConversationSummary) => void;
  /**
   * Pinned in the view being LOOKED AT, which inside a folder is not the global
   * pin. It only picks the Pin/Unpin label, but a label that says "Pin" over a
   * chat already at the top of the folder is a label that lies.
   */
  isPinnedInView: boolean;
  /** Absent when the conversation is not in a folder — nothing to remove it from. */
  onRemoveFromFolder?: (conversationId: string) => void;
  /** Absent when folders are unavailable — the action then does not exist. */
  onMoveToFolder?: (conversationId: string) => void;
  /** The row's measured height, for A-2's edges (`rowCenters`). */
  onRowHeight: (conversationId: string, height: number) => void;
}

const ChatRow = React.memo(function ChatRow({
  item,
  onMute,
  onUnmute,
  onBlock,
  onDelete,
  onPin,
  onUnpin,
  onChatPress,
  isPinnedInView,
  onMoveToFolder,
  onRemoveFromFolder,
  onRowHeight,
}: ChatRowProps) {
  const conversationId = item.conversation.conversation_id || "";
  const isDirectChat = item.conversation.conversation_type === "DIRECT";
  const otherUserId = item.otherUser?.user_id;

  const handleMute = useCallback(() => onMute(conversationId), [onMute, conversationId]);
  const handleUnmute = useCallback(() => onUnmute(conversationId), [onUnmute, conversationId]);
  const handleBlock = useCallback(() => {
    if (otherUserId) onBlock(otherUserId);
  }, [onBlock, otherUserId]);
  const handleDelete = useCallback(
    () => onDelete(conversationId, !isDirectChat),
    [onDelete, conversationId, isDirectChat],
  );
  const handlePin = useCallback(() => onPin(conversationId), [onPin, conversationId]);
  const handleUnpin = useCallback(() => onUnpin(conversationId), [onUnpin, conversationId]);
  const handlePress = useCallback(() => onChatPress(item), [onChatPress, item]);
  const handleMoveToFolder = useMemo(
    () => (onMoveToFolder ? () => onMoveToFolder(conversationId) : undefined),
    [onMoveToFolder, conversationId],
  );
  const handleRemoveFromFolder = useMemo(
    () => (onRemoveFromFolder ? () => onRemoveFromFolder(conversationId) : undefined),
    [onRemoveFromFolder, conversationId],
  );
  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => onRowHeight(conversationId, event.nativeEvent.layout.height),
    [onRowHeight, conversationId],
  );

  return (
    <View onLayout={handleLayout}>
      <LongPressChatRow
        conversationId={conversationId}
        otherUserId={otherUserId}
        isMuted={item.isMuted || false}
        isPinned={isPinnedInView}
        onMute={handleMute}
        onUnmute={handleUnmute}
        onBlock={handleBlock}
        onDelete={handleDelete}
        onPin={handlePin}
        onUnpin={handleUnpin}
        showBlockAction={isDirectChat}
        onMoveToFolder={handleMoveToFolder}
        onRemoveFromFolder={handleRemoveFromFolder}
      >
        <ChatListItem item={item} onPress={handlePress} />
      </LongPressChatRow>
    </View>
  );
});

export default function ChatsScreen() {
  const { theme } = useTheme();
  const router = useGuardedRouter();
  const { userId } = useAuthUser();
  const { locationText } = useLocationContext();
  const insets = useSafeAreaInsets();
  const { isNetworkDrawerVisible, openNetworkDrawer, closeNetworkDrawer } = useNetworkDrawer();
  const [isUserSearchModalVisible, setIsUserSearchModalVisible] = useState(false);
  const [isCreateGroupModalVisible, setIsCreateGroupModalVisible] = useState(false);
  const [isDiscoverGroupsVisible, setIsDiscoverGroupsVisible] = useState(false);

  const styles = useMemo(() => createStyles(theme), [theme]);
  const hasGlassSupport = useLiquidGlass();

  // In-chat lag: tell useSummaries (app-root SummariesProvider) when the chats list is
  // on/off screen. While the user is inside a chat this list is off-screen, so
  // useSummaries throttles its heavy aggregation hard (it was re-running on every
  // presence/reaction event and janking the chat — query spikes to seconds on a
  // group-with-rooms). On focus it flips active + fires an immediate catch-up.
  const focusInfra = useInfra();
  useFocusEffect(
    useCallback(() => {
      if (!focusInfra) return;
      focusInfra.emitter.emit("chatslist_focus");
      return () => focusInfra.emitter.emit("chatslist_blur");
    }, [focusInfra]),
  );
  const [searchVisible, setSearchVisible] = useState(false);
  const searchRef = useRef<PrivateTextInputRef>(null);
  // What the orbs' frosted backdrop blurs on Android: expo-blur (SDK 55+) blurs
  // only a BlurTargetView it is pointed at, and draws a flat tint without one.
  const listBlurTarget = useRef<View>(null);
  // Guards the create-group entry gate against a rapid double-fire of the
  // "chats:createGroup" event (the FAB action can emit twice), which otherwise
  // stacks two "Group limit reached" alerts.
  const createGroupGateBusy = useRef(false);
  // The same guard, for the same reason — the FAB emits twice, and
  // without this one tap creates two folders.
  const createFolderGateBusy = useRef(false);
  const [folderPromptVisible, setFolderPromptVisible] = useState(false);
  const [folderMenu, setFolderMenu] = useState<{ folder_id: string; name: string } | null>(null);
  const [upgradeReason, setUpgradeReason] = useState<UpgradeReason | null>(null);
  const {
    folders,
    folderOf,
    folderPinned,
    createFolder,
    renameFolder,
    deleteFolder,
    reorderFolders,
    assign: assignFolder,
    assignMany: assignFolderMany,
    setFolderPin,
  } = useConversationFolders(userId);
  const [activeFolderId, setActiveFolderId] = useState<string | null>(null);
  const [folderPickerFor, setFolderPickerFor] = useState<string | null>(null);
  const [folderAddOpen, setFolderAddOpen] = useState(false);
  const [folderReorderOpen, setFolderReorderOpen] = useState(false);

  // Platform-specific styles - dynamic based on safe area
  const dynamicTopPadding = insets.top + 70;

  // Pinned-orbs section — derived from the live top inset like everything else
  // on this screen, never a baked-in status-bar height. The
  // per-platform gap preserves the tuned spacing below the GlassHeader.
  const orbsContentPadding = { paddingTop: insets.top + (Platform.OS === "android" ? 53 : 48) };

  const orbsContainerStyle =
    Platform.OS === "android" ? styles.orbsContainerAndroid : styles.orbsContainerIos;

  // Get chat list logic from hook
  const {
    pinnedConversations,
    mainListConversations,
    loading,
    refreshing,
    searchQuery,
    setSearchQuery,
    appliedSearchQuery,
    handleChatPress,
    handleRefresh,
    handleSilentRefresh,
  } = useChatListFlow({
    userId: userId || undefined,
    showGroupChats: true,
  });

  // Get conversation creation hook
  const { createConversation } = useConversationsContext();
  const { handleSelectUsers, isCreatingConversation, pendingGroupUsers, clearPendingGroupUsers } =
    useConversationCreation(userId, createConversation, handleRefresh);

  // OPTIMIZATION: Use shared context instead of creating new hook instance
  // This prevents duplicate subscriptions and queries across screens
  const {
    pendingDirectRequests,
    totalPendingCount,
    pendingSentCount,
    receivedKeys,
    seenKeys,
    dismissedKeys,
    recordsListed: requestsRecordsListed,
    dismissReceivedRow,
    refresh: refreshMessageRequests,
  } = useMessageRequestsContext();

  // OPTIMIZATION: Use shared context instead of creating new hook instance
  const { blockedUsers, blockedByUsers, refresh: refreshBlockedUsers } = useBlockedUsersContext();

  // The trial notices show as closable banners. Only once the seen and
  // dismissed sets are read: before that "nothing dismissed" is not a fact.
  const {
    notices,
    dismissedKeys: dismissedNoticeKeys,
    seenKeys: seenNoticeKeys,
    resolved: noticesResolved,
    dismissBanners,
  } = useNotices(userId || "");

  // Subscription state drives the expiry banner (warning / grace).
  const {
    tier,
    subscription,
    state: subscriptionState,
    daysUntilAccessEnds,
    loading: subscriptionLoading,
  } = useSubscription(userId || undefined);

  // Folders are a paid feature, so a lapsed subscription puts the
  // chat list back exactly as it was before folders existed — no strip, no
  // filing, no filter. The rows themselves are left in the database untouched:
  // gates guard actions, never stored state, so re-subscribing restores the
  // folders instead of asking the user to rebuild them.
  //
  // Fails OPEN while the tier is still resolving, like the create-group gate
  // does — otherwise every paying user's strip flashes away on each mount.
  const foldersPresent = folders.length > 0 && (subscriptionLoading || canUseFolders(tier));
  // The strip floats in the same absolute stack as the pinned orbs, so the list
  // has to clear it as well. Added to BOTH variants — the strip can be on screen
  // with no pinned conversations at all, and that case is exactly the one an
  // "only when there are orbs" adjustment would miss.
  const activeFolder = useMemo(
    () =>
      foldersPresent && activeFolderId
        ? (folders.find(f => f.folder_id === activeFolderId) ?? null)
        : null,
    [foldersPresent, activeFolderId, folders],
  );
  // The gap above the chips, on the surface actually being rendered. The header
  // above them is a liquid-glass panel only on iOS that supports it; everywhere
  // else it is the fallback, which sits 1pt differently against the strip.
  const folderStripTopSpacing =
    FOLDER_STRIP_GAP + (Platform.OS === "ios" && hasGlassSupport ? 0 : FOLDER_STRIP_GAP_NON_GLASS);
  const folderStripClearance = foldersPresent ? FOLDER_STRIP_HEIGHT + folderStripTopSpacing : 0;
  // Minus the slack, so the first row starts just under the chips instead of a
  // header's worth of empty space below them.
  const folderListClearance = foldersPresent ? folderStripClearance - FOLDER_STRIP_LIST_SLACK : 0;
  const orbsTopSpacing = foldersPresent ? ORBS_TOP_SPACING_WITH_STRIP : ORBS_TOP_SPACING;
  // How much shorter the orb block is once the chips take over the gap above it.
  const orbsShrink = ORBS_TOP_SPACING - orbsTopSpacing;
  const contentPaddingStyle = {
    paddingTop:
      dynamicTopPadding +
      130 -
      orbsShrink +
      folderListClearance -
      (foldersPresent ? 0 : ORBS_LIST_SLACK) +
      (Platform.OS === "android" ? ORBS_LIST_GAP_ANDROID : 0),
  };
  const contentPaddingNoGroupsStyle = {
    paddingTop:
      dynamicTopPadding +
      folderListClearance +
      (Platform.OS === "android" ? ORBS_LIST_GAP_ANDROID : 0),
  };

  // Get swipe actions for chat items
  const { handleMute, handleUnmute, handleBlock, handleDelete, handlePin, handleUnpin } =
    useSwipeActions({
      userId: userId || "",
      // Pin/unpin/delete/mute are local-first writes that emit
      // `conversations_changed` → useSummaries reactively patches the list. Use the
      // SILENT refresh (same as focus auto-refresh) so the action does NOT flash the
      // pull-to-refresh spinner; a full handleRefresh here was redundant with the
      // reactive emit and surfaced the spinner on every swipe action.
      onActionComplete: handleSilentRefresh,
    });

  // Group leave/delete/transfer runs through the ONE canonical flow (shared with
  // group-info). A DIRECT chat keeps the existing swipe delete; a GROUP routes
  // here so the owner gets the "choose a new owner" picker (or delete), an admin
  // /member leaves — identical to the group-info button, no dual path.
  const groupExit = useGroupExitFlow({ userId: userId || null });
  const onDeleteConversation = useCallback(
    (conversationId: string, isGroup: boolean) => {
      if (isGroup) {
        void groupExit.requestGroupExit(conversationId);
      } else {
        handleDelete(conversationId, false);
      }
    },
    [groupExit, handleDelete],
  );

  // FAB event listeners. These are GLOBAL DeviceEventEmitter events emitted by
  // the tab bar; every mounted ChatsScreen registers a listener. When navigation
  // leaves more than one ChatsScreen mounted (e.g. `replace("/(tabs)")` from a
  // /g bounce stacks a second (tabs)), an unguarded listener fires on ALL of
  // them, so one FAB tap opened the drawer on every instance → duplicate modals
  // on Android. Gate on `navigation.isFocused()` so only the visible
  // screen responds — the correct target for a UI-command event, on any platform.
  const navigation = useNavigation();
  useEffect(() => {
    const searchSub = DeviceEventEmitter.addListener("chats:search", () => {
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
    const createGroupSub = DeviceEventEmitter.addListener("chats:createGroup", () => {
      if (!navigation.isFocused()) return;
      // FREE tier is capped at 1 private group. Gate at the ENTRY so the modal
      // does not even open once the cap is reached — surface the message instead
      // (the public-group lock + a submit-time re-check live inside the modal as
      // defense-in-depth). Fail open on any error so creation is never wrongly
      // blocked; the modal's own gate still applies.
      if (createGroupGateBusy.current) return;
      createGroupGateBusy.current = true;
      void (async () => {
        try {
          if (userId) {
            const { tier: myTier } = await subscriptionService.resolveTier(userId);
            const rows = await getLocalFirstInfra().db.getAll<{ count: number }>(
              // Mirrors the modal's submit-time count: the active
              // membership join + deleted_at guard so groups you created then
              // left/deleted don't count toward the FREE 1-private-group cap.
              `SELECT COUNT(*) as count FROM conversations c
               INNER JOIN conversation_participants cp ON cp.conversation_id = c.conversation_id
               WHERE cp.user_id = ? AND cp.left_at IS NULL
                 AND c.created_by = ? AND c.conversation_type = 'GROUP'
                 AND COALESCE(c.is_public, 0) = 0 AND c.deleted_at IS NULL`,
              [userId, userId],
            );
            if (!canCreatePrivateGroup(myTier, rows[0]?.count ?? 0)) {
              showAlert(
                "Group limit reached",
                "Free accounts can create 1 private group. Upgrade to Premium or VIP to create more.",
              );
              return;
            }
          }
          setIsCreateGroupModalVisible(true);
        } catch (err) {
          console.warn("[ChatsScreen] group-create gate check failed:", err);
          setIsCreateGroupModalVisible(true); // fail open
        } finally {
          createGroupGateBusy.current = false;
        }
      })();
    });
    const publicGroupsSub = DeviceEventEmitter.addListener("chats:publicGroups", () => {
      if (!navigation.isFocused()) return;
      setIsDiscoverGroupsVisible(true);
    });
    // Gated at the ENTRY, like create-group: a FREE user gets the
    // upgrade prompt instead of a naming dialog that would fail on submit.
    const createFolderSub = DeviceEventEmitter.addListener("chats:createFolder", () => {
      if (!navigation.isFocused()) return;
      if (createFolderGateBusy.current) return;
      createFolderGateBusy.current = true;
      void (async () => {
        try {
          if (userId) {
            const { tier } = await subscriptionService.resolveTier(userId);
            if (!canUseFolders(tier)) {
              setUpgradeReason("folders");
              return;
            }
          }
          setFolderPromptVisible(true);
        } catch {
          // Fail OPEN, as the create-group gate does: a tier lookup that failed
          // must not block a paying user. The server gate still applies.
          setFolderPromptVisible(true);
        } finally {
          createFolderGateBusy.current = false;
        }
      })();
    });
    return () => {
      searchSub.remove();
      createGroupSub.remove();
      publicGroupsSub.remove();
      createFolderSub.remove();
    };
  }, [setSearchQuery, userId, navigation]);

  // OPTIMIZATION: Combined refresh on focus - reduces 3 useEffect hooks to 1
  // All refreshes run after animations complete via InteractionManager
  useCombinedRefreshOnFocus([
    { fn: handleSilentRefresh, staleMs: 7000 }, // Chat list (no loading UI)
    { fn: refreshMessageRequests, staleMs: 5000 }, // Message requests (PubSub handles real-time)
    { fn: refreshBlockedUsers, staleMs: 5000 }, // Blocked users (PubSub handles real-time)
  ]);

  // Safety checks
  const safeMainList = mainListConversations || [];
  const safePinnedConversations = pinnedConversations || [];

  // The top horizontal section: pinned conversations, as orbs.
  //
  // EMPTY WHILE SEARCHING. The list below now includes pinned chats when a
  // query is active — pinning one used to hide it from search entirely — so leaving the orbs up would show the same conversation twice,
  // once as an orb and once as a row. Searching means "show me what matches",
  // and one set of results is the answer to that; the orb strip is the chrome
  // of the default view, not part of a result set.
  //
  // PER FOLDER. A conversation lives in exactly one folder, so a
  // folder shows the chats pinned inside it and All shows every pinned chat.
  // The pin itself stays global — filing a chat does not unpin it, and moving
  // it to another folder carries the pin along.
  const topBubbles = useMemo(() => {
    if (appliedSearchQuery.trim()) return [];
    if (foldersPresent && activeFolderId) {
      // Both lists, because a chat pinned in its folder may be an ordinary row
      // in All and vice versa — which side of the global split it arrived on
      // says nothing about where it belongs here.
      return [...safePinnedConversations, ...safeMainList]
        .filter(
          c =>
            folderOf.get(c.conversation.conversation_id ?? "") === activeFolderId &&
            folderPinned.has(c.conversation.conversation_id ?? ""),
        )
        .sort(byLastMessageDesc);
    }
    return [...safePinnedConversations];
  }, [
    safePinnedConversations,
    safeMainList,
    appliedSearchQuery,
    foldersPresent,
    activeFolderId,
    folderOf,
    folderPinned,
  ]);

  // The backdrop must cover exactly what is IN the floating stack, and the orbs
  // are in it only when there are pinned chats. It used to be sized for the orbs
  // unconditionally; once the strip could put the stack on screen on its own,
  // that left a header-sized sheet of frost hanging over the list, hiding the
  // rows of a folder with nothing pinned in it.
  // The container's own height, so the backdrop below is not clipped away.
  const orbsContentTail = {
    paddingBottom: topBubbles.length === 0 && foldersPresent ? FOLDER_STRIP_BACKDROP_TAIL : 0,
  };
  const frostedBackdropHeight = {
    height:
      insets.top +
      (Platform.OS === "android" ? 53 : 48) +
      folderStripClearance +
      (topBubbles.length > 0
        ? ORBS_BLOCK_HEIGHT - orbsShrink
        : foldersPresent
          ? FOLDER_STRIP_BACKDROP_TAIL
          : 0),
  };

  // Hide DMs in BOTH directions: users I blocked AND users who blocked me. A
  // blocked user must not see the person who blocked them ("invisible when
  // blocked"), and a blocker shouldn't see the user they blocked. (The server
  // also rejects the blocked party's messages; this hides the existing thread.)
  const blockedIdSet = useMemo(() => {
    const ids = new Set<string>();
    blockedUsers.forEach(u => u.blocked_user_id && ids.add(u.blocked_user_id));
    blockedByUsers.forEach(u => u.blocker_user_id && ids.add(u.blocker_user_id));
    return ids;
  }, [blockedUsers, blockedByUsers]);

  // Apply the block filter, then the search filter, to the main list.
  const displayMainList = useMemo(() => {
    // Inside a folder the source is BOTH lists. A chat pinned in All is not in
    // safeMainList, but if its folder does not pin it, it is an ordinary row
    // here — taking only safeMainList would make it vanish from its own folder.
    const source =
      foldersPresent && activeFolderId
        ? [...safePinnedConversations, ...safeMainList].sort(byLastMessageDesc)
        : safeMainList;
    const visible = source.filter(s => {
      if (s.conversation.conversation_type !== "GROUP") {
        const otherId = s.otherUser?.user_id;
        if (otherId && blockedIdSet.has(otherId)) return false;
      }
      return true;
    });

    // One more layer, not new architecture. A null activeFolderId is
    // "All" — the absence of a filter, never a stored folder. Gated on
    // foldersPresent so a lapsed subscription cannot leave the list stuck
    // inside a folder the user can no longer see or leave.
    const foldered =
      foldersPresent && activeFolderId
        ? visible.filter(
            s =>
              folderOf.get(s.conversation.conversation_id ?? "") === activeFolderId &&
              !folderPinned.has(s.conversation.conversation_id ?? ""),
          )
        : visible;

    // The query the hook applied, never the one being typed: filtered by both,
    // the list was the result of two different searches at once.
    if (!appliedSearchQuery.trim()) return foldered;

    const query = appliedSearchQuery.toLowerCase().trim();
    return foldered.filter(s => {
      const name =
        s.conversation.conversation_type === "GROUP"
          ? s.conversation.name || ""
          : (knownPeerName(s.otherUser) ?? "");
      const messagePreview = s.lastMessageDecrypted || s.lastMessage?.encrypted_content || "";
      return name.toLowerCase().includes(query) || messagePreview.toLowerCase().includes(query);
    });
  }, [
    safeMainList,
    safePinnedConversations,
    appliedSearchQuery,
    blockedIdSet,
    foldersPresent,
    activeFolderId,
    folderOf,
    folderPinned,
  ]);

  // Unread per chip. Computed from the UNFILTERED lists on purpose: the whole
  // point of the dot is to report on the folders you are not looking at.
  // CHANNELs are left out for the same reason useSummaries leaves them out of
  // its totals — a channel's unread reaches the user through its parent group.
  //
  // Unread is not only messages (one level up). A mention and a
  // reaction each clear on their OWN cursor — last_seen_mention_at and
  // last_seen_reaction_at, both advanced by the viewport, not by opening the
  // chat — so a conversation whose message count has gone to zero can still be
  // carrying either one, and the row in the list draws a badge for it. Standing
  // in another folder, that badge is behind a chip with nothing on it.
  //
  // Added together rather than kept apart, which is the opposite of what the
  // row does and is right for the same reason RoomSlider's edge pill adds them:
  // the payload here is a DOT. The question it answers is "is there something
  // over there", and a folder holding only an unread reaction is a folder with
  // something in it.
  const { unreadFolderIds, hasUnreadAnywhere } = useMemo(() => {
    const ids = new Set<string>();
    let any = false;
    for (const c of [...safePinnedConversations, ...safeMainList]) {
      if (c.conversation.conversation_type === "CHANNEL") continue;
      if (c.unreadCount + c.unreadMentionCount + c.unreadReactionCount <= 0) continue;
      any = true;
      const folderId = folderOf.get(c.conversation.conversation_id ?? "");
      if (folderId) ids.add(folderId);
    }
    return { unreadFolderIds: ids, hasUnreadAnywhere: any };
  }, [safePinnedConversations, safeMainList, folderOf]);

  const folderedIds = useMemo(() => new Set(folderOf.keys()), [folderOf]);

  const folderAddCandidates = useMemo(() => {
    if (!activeFolder) return [];
    return [...safePinnedConversations, ...safeMainList].filter(
      c => folderOf.get(c.conversation.conversation_id ?? "") !== activeFolder.folder_id,
    );
  }, [activeFolder, safePinnedConversations, safeMainList, folderOf]);

  // Calculate offsetTop for pull-to-refresh spinner position
  // Plus the strip's clearance, like the list padding and the frosted
  // backdrop. The spinner is positioned under the floating stack, and the strip
  // is part of that stack — without this it came down on top of the chips.
  const pullToRefreshOffset =
    (Platform.OS === "android" ? 90 : 95) +
    folderStripClearance +
    (topBubbles.length > 0 ? ORBS_BLOCK_HEIGHT - orbsShrink : 0) +
    // A little clear of the stack's frosted edge, which otherwise covered the
    // spinner's top when both folders and pinned chats were shown.
    (topBubbles.length > 0 || foldersPresent ? 12 : 0);

  const { onViewableItemsChanged: onViewableChats } = usePresenceOfVisibleChats();

  // A-2: an avatar shrinks and fades as its row reaches the top or
  // bottom edge, the safe-area insets. The list's scroll, its edges and each
  // row's centre are shared values the rows' avatars read on the UI thread
  // (`useListEdge`). The centres come from the list's own layout (`rowCenters`):
  // the content's top padding, the header, then each measured row.
  const listPaddingTop = (topBubbles.length > 0 ? contentPaddingStyle : contentPaddingNoGroupsStyle)
    .paddingTop;
  const edgeScroll = useSharedValue(0);
  const edgeBoxValue = useSharedValue<{ top: number; bottom: number } | null>(null);
  const edgeCenters = useSharedValue<Record<string, number>>({});
  const listEdge = useMemo<ListEdge>(
    () => ({ scrollY: edgeScroll, edges: edgeBoxValue, centers: edgeCenters }),
    [edgeScroll, edgeBoxValue, edgeCenters],
  );
  // Android's stretch overscroll can report an offset past the content's ends.
  const clampEdgeScroll = Platform.OS === "android";
  const edgeScrollHandler = useAnimatedScrollHandler(
    {
      onScroll: event => {
        edgeScroll.value = edgeScrollY(
          event.contentOffset.y,
          event.contentSize.height,
          event.layoutMeasurement.height,
          clampEdgeScroll,
        );
      },
    },
    [clampEdgeScroll],
  );
  // The edges are the window's (`edgeBox`), never a height the list measured.
  const { height: windowHeight } = useWindowDimensions();
  useEffect(() => {
    const box = edgeBox(windowHeight, insets.top, insets.bottom);
    edgeBoxValue.value = box;
    logger.info("[Chats] A-2 edge box", {
      windowHeight,
      insetTop: insets.top,
      insetBottom: insets.bottom,
      top: box.top,
      bottom: box.bottom,
    });
  }, [edgeBoxValue, windowHeight, insets.top, insets.bottom]);
  // The list's own height is logged beside the box, so a device run shows the
  // two side by side; nothing reads it.
  const onListLayout = useCallback((event: LayoutChangeEvent) => {
    const { y, height } = event.nativeEvent.layout;
    logger.info("[Chats] A-2 list laid out", { y, height });
  }, []);
  // The header's height: 0 when there is none, unknown (null) until it is laid out.
  const [measuredHeaderHeight, setMeasuredHeaderHeight] = useState<number | null>(null);
  const onHeaderLayout = useCallback(
    (event: LayoutChangeEvent) => setMeasuredHeaderHeight(event.nativeEvent.layout.height),
    [],
  );
  const rowHeights = useRef(new Map<string, number>());
  const edgeLayout = useRef({
    order: [] as string[],
    paddingTop: 0,
    headerHeight: null as number | null,
  });
  const centersQueued = useRef(false);
  // The centres line is written when what it reports changed, never per write.
  const centresChanged = useMemo(() => whenChanged(), []);
  const writeCenters = useCallback(() => {
    centersQueued.current = false;
    const { order, paddingTop, headerHeight } = edgeLayout.current;
    // Before the header is measured no row's place is known: every avatar stays still.
    const centers =
      headerHeight === null ? {} : rowCenters(order, rowHeights.current, paddingTop, headerHeight);
    edgeCenters.value = centers;
    const placed = Object.values(centers);
    const centresLine = centresChanged({
      rows: order.length,
      placed: placed.length,
      paddingTop,
      headerHeight,
      first: placed.length > 0 ? placed[0] : null,
      last: placed.length > 0 ? placed[placed.length - 1] : null,
    });
    if (centresLine) logger.info("[Chats] A-2 centres", centresLine);
  }, [edgeCenters, centresChanged]);
  const onRowHeight = useCallback(
    (conversationId: string, height: number) => {
      if (rowHeights.current.get(conversationId) === height) return;
      rowHeights.current.set(conversationId, height);
      // A first layout reports every row at once: one write for all of them.
      if (centersQueued.current) return;
      centersQueued.current = true;
      requestAnimationFrame(writeCenters);
    },
    [writeCenters],
  );

  // Render item for FlatList (must be before early returns - Rules of Hooks).
  // ChatRow (defined at module scope above) memoizes the per-row tree and
  // binds conversationId once — see ChatRow's comment for the full why.
  // Pinning is per VIEW. In All the existing global pin is what "pinned" means
  // and nothing changes; inside a folder it means the top of THAT folder, so
  // the same two buttons write conversation_folder_items instead. Without this
  // split, pinning inside a folder would silently reorder All as well.
  const pinInView = useCallback(
    (conversationId: string) => {
      if (activeFolder) void setFolderPin(conversationId, true);
      else handlePin(conversationId);
    },
    [activeFolder, setFolderPin, handlePin],
  );
  const unpinInView = useCallback(
    (conversationId: string) => {
      if (activeFolder) void setFolderPin(conversationId, false);
      else handleUnpin(conversationId);
    },
    [activeFolder, setFolderPin, handleUnpin],
  );

  const removeFromFolder = useCallback(
    (conversationId: string) => {
      void assignFolder(conversationId, null).catch(err => {
        showAlert(
          "Couldn't remove",
          formatUserError(
            humanizeError(err, {
              message: "Couldn't take the chat out of its folder. Try again.",
              code: "FOLDER-004",
              retryable: true,
            }),
          ),
        );
      });
    },
    [assignFolder],
  );

  const renderChatItem: ListRenderItem<ConversationSummary> = useCallback(
    ({ item }) => (
      <ChatRow
        item={item}
        onMute={handleMute}
        onUnmute={handleUnmute}
        onBlock={handleBlock}
        onDelete={onDeleteConversation}
        onPin={pinInView}
        onUnpin={unpinInView}
        onChatPress={handleChatPress}
        isPinnedInView={
          activeFolder ? folderPinned.has(item.conversation.conversation_id ?? "") : !!item.isPinned
        }
        onMoveToFolder={foldersPresent ? setFolderPickerFor : undefined}
        onRemoveFromFolder={
          activeFolder && folderOf.has(item.conversation.conversation_id ?? "")
            ? removeFromFolder
            : undefined
        }
        onRowHeight={onRowHeight}
      />
    ),
    [
      onRowHeight,
      handleMute,
      handleUnmute,
      handleBlock,
      onDeleteConversation,
      pinInView,
      unpinInView,
      handleChatPress,
      foldersPresent,
      activeFolder,
      folderPinned,
      folderOf,
      removeFromFolder,
    ],
  );

  // A device added to the account, while its sibling hands the account over (items 8, 11, 12).
  const ownHandover = useOwnHandover();
  // The account's suspension: a banner wherever the list is, folders included.
  const { suspension } = useAccountSuspension(userId);

  // Header component for FlatList (grace banner + trial notice banners + the one requests row)
  const ListHeader = useMemo(() => {
    const inFolder = activeFolder !== null;
    const hasExpiry = showsExpiryBanner({ state: subscriptionState, inFolder });
    // The grace banner ("ends soon" is a Notice) and the chat requests belong to All:
    // a folder holds the chats filed into it, and neither is one.
    // The requests are ONE compact row, received and sent counted
    // from the shared context, so it follows the emit like the rest of the screen.
    // Drawn while a received request the user has not seen exists, and closable: `requestsEntryOf` is the one answer the plus badge shares.
    const requestCounts = requestCountsOf({ totalPendingCount, pendingSentCount });
    // Only the X hides the row: opening the Requests page
    // clears the badge, not the row.
    const hasRequests = requestsEntryOf({
      receivedKeys,
      seenKeys,
      dismissedKeys,
      inFolder,
      recordsListed: requestsRecordsListed,
    }).showsRow;
    const noticeBanners = noticesResolved
      ? bannerNoticesOf({
          notices,
          dismissedKeys: dismissedNoticeKeys,
          seenKeys: seenNoticeKeys,
          inFolder,
        })
      : [];
    // The hand-over notice is the device's, not a folder's: shown wherever the list is.
    const hasHandover = ownHandover.kind === "bringing" || ownHandover.kind === "waiting";
    if (!suspension && !hasHandover && !hasRequests && !hasExpiry && noticeBanners.length === 0) {
      return null;
    }
    return (
      <>
        {suspension && <SuspensionBanner until={suspension.until} />}
        {hasHandover && <OwnHandoverNotice state={ownHandover} />}
        {noticeBanners.map(notice => (
          <NoticeBanner
            key={notice.key}
            notice={notice}
            onClose={() => {
              dismissBanners().catch(err =>
                logger.error("[Chats] closing the notice banner failed", { err }),
              );
            }}
          />
        ))}
        {hasExpiry && (
          <ExpiryBanner
            state={subscriptionState}
            daysUntilAccessEnds={daysUntilAccessEnds}
            tier={tier}
          />
        )}
        {hasRequests && (
          <RequestsRow
            received={requestCounts.received}
            sent={requestCounts.sent}
            onClose={() => {
              dismissReceivedRow().catch(err =>
                logger.error("[Chats] closing the requests row failed", { err }),
              );
            }}
          />
        )}
      </>
    );
  }, [
    totalPendingCount,
    pendingSentCount,
    receivedKeys,
    seenKeys,
    dismissedKeys,
    requestsRecordsListed,
    dismissReceivedRow,
    notices,
    dismissedNoticeKeys,
    noticesResolved,
    dismissBanners,
    activeFolder,
    subscriptionState,
    daysUntilAccessEnds,
    tier,
    ownHandover,
    suspension,
  ]);

  // A-2: the rows' centres follow the list's order, padding and header.
  const headerHeight = ListHeader === null ? 0 : measuredHeaderHeight;
  useEffect(() => {
    if (ListHeader === null) setMeasuredHeaderHeight(null);
  }, [ListHeader]);
  useEffect(() => {
    edgeLayout.current = {
      order: displayMainList.map(c => c.conversation.conversation_id ?? ""),
      paddingTop: listPaddingTop,
      headerHeight,
    };
    writeCenters();
  }, [displayMainList, listPaddingTop, headerHeight, writeCenters]);

  // Empty component for FlatList
  const isSearching = appliedSearchQuery.trim() !== "";
  const ListEmpty = useMemo(() => {
    if (topBubbles.length > 0) return null; // Don't show empty if we have top bubbles
    // A search that matched nothing is not an empty list: SearchNoResults says
    // so above the keyboard, and the "start your first chat" state stays out.
    if (isSearching) return null;
    if (activeFolder) {
      return (
        <View style={styles.emptyContainer}>
          <View style={styles.emptyIconCircle}>
            <IconSymbol name="folder" size={34} color={theme.colors.primary} />
          </View>
          <Text style={styles.emptyTitle}>{activeFolder.name} is empty</Text>
          <Text style={styles.emptySubtitle}>
            Add conversations to keep them together. A chat lives in one folder at a time.
          </Text>
          <View style={styles.emptyActions}>
            <Pressable style={styles.emptyButtonPrimary} onPress={() => setFolderAddOpen(true)}>
              <IconSymbol name="plus" size={16} color={theme.colors.background} />
              <Text style={styles.emptyButtonPrimaryText}>Add conversations</Text>
            </Pressable>
          </View>
        </View>
      );
    }
    return (
      <View style={styles.emptyContainer}>
        <View style={styles.emptyIconCircle}>
          <IconSymbol name="message" size={34} color={theme.colors.primary} />
        </View>
        <Text style={styles.emptyTitle}>No chats yet</Text>
        <Text style={styles.emptySubtitle}>
          Join a public group or add a friend to start your first conversation.
        </Text>
        <View style={styles.emptyActions}>
          <Pressable
            style={styles.emptyButtonPrimary}
            onPress={() => setIsDiscoverGroupsVisible(true)}
          >
            <IconSymbol name="person.2.fill" size={16} color={theme.colors.background} />
            <Text style={styles.emptyButtonPrimaryText}>Find a public group</Text>
          </Pressable>
          <Pressable
            style={styles.emptyButtonSecondary}
            onPress={() => {
              // Add-friend lives on the Friends tab. The chats UserSearchModal is
              // configured for GROUP creation (minSelection 2), so reuse the
              // Friends tab's existing single-select add-friend flow instead of
              // opening the group picker. Navigate, then fire the same event the
              // Friends header uses (after the transition so its listener is live).
              router.push("/friends" as any);
              InteractionManager.runAfterInteractions(() =>
                DeviceEventEmitter.emit("friends:addFriend"),
              );
            }}
          >
            <IconSymbol name="person.badge.plus" size={16} color={theme.colors.primary} />
            <Text style={styles.emptyButtonSecondaryText}>Find a friend</Text>
          </Pressable>
        </View>
      </View>
    );
  }, [
    topBubbles.length,
    activeFolder,
    isSearching,
    theme.colors.primary,
    theme.colors.background,
    styles,
    router,
  ]);

  /**
   * How much of the bottom belongs to the floating tab bar rather than to this
   * screen.
   *
   * The bar is not in flow, so anything measuring itself against the screen's
   * full height is measuring against space it does not have. The list already
   * reserved this; the loading state did not, which is why its spinner sat
   * below the middle of what a reader can actually see.
   */
  const bottomChromeInset = bottomChromeInsetFor(Platform.OS, hasGlassSupport, insets.bottom);

  // Show loading on initial load
  if (loading && displayMainList.length === 0 && topBubbles.length === 0) {
    return (
      <View style={styles.container}>
        <GlassHeader
          title="Chats"
          showLocationStatus={true}
          locationText={locationText}
          onLocationPress={openNetworkDrawer}
        />
        <View style={[styles.flexOne, { paddingBottom: bottomChromeInset }]}>
          <LoadingSpinner message="Loading chats..." />
        </View>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      {/* Scrollable chat list - scrolls behind fixed elements */}
      <BlurTargetView ref={listBlurTarget} style={{ flex: 1 }}>
        <ListEdgeContext.Provider value={listEdge}>
          <PullToRefresh
            refreshing={refreshing}
            onRefresh={handleRefresh}
            offsetTop={pullToRefreshOffset}
            animatedList
          >
            <Animated.FlatList
              data={displayMainList}
              // The conversation alone. A new message or a new unread count arrives
              // as a new summary object (useSummaries never mutates one it has set),
              // and the row's memo re-renders it in place; keyed by those values,
              // every message remounted the row and moved the scroll position.
              keyExtractor={item => item.conversation.conversation_id ?? ""}
              renderItem={renderChatItem}
              onScroll={edgeScrollHandler}
              scrollEventThrottle={16}
              onLayout={onListLayout}
              // The visible DM rows' presence is read through their doors.
              onViewableItemsChanged={onViewableChats}
              // The search field is a sibling of this list, so with the default
              // ("never") the FIRST tap on a result is spent dismissing the
              // keyboard and never reaches the row — the user taps a chat and
              // nothing happens. "handled" lets the row's press win and
              // the keyboard close with it.
              keyboardShouldPersistTaps="handled"
              style={styles.scrollView}
              contentContainerStyle={[
                styles.scrollContent,
                topBubbles.length > 0 ? contentPaddingStyle : contentPaddingNoGroupsStyle,
                displayMainList.length === 0 && { flexGrow: 1 },
                { paddingBottom: bottomChromeInset },
              ]}
              showsVerticalScrollIndicator={false}
              ListHeaderComponent={
                ListHeader === null ? null : <View onLayout={onHeaderLayout}>{ListHeader}</View>
              }
              ListEmptyComponent={ListEmpty}
              ItemSeparatorComponent={() => (
                <View
                  style={{
                    height: 1,
                    backgroundColor: "rgba(255, 255, 255, 0.18)",
                    marginLeft: 80,
                    marginRight: theme.spacing.md,
                  }}
                />
              )}
              // Better Android scroll behavior
              overScrollMode="always"
            />
          </PullToRefresh>
        </ListEdgeContext.Provider>
      </BlurTargetView>

      {/* Floating Glass Orbs - pinned conversations with frosted backdrop */}
      {(topBubbles.length > 0 || foldersPresent) && (
        <View style={orbsContainerStyle}>
          {/* Frosted glass backdrop */}
          <BlurView
            intensity={Platform.OS === "ios" ? 25 : 40}
            tint="dark"
            blurMethod={Platform.OS === "android" ? "dimezisBlurView" : undefined}
            blurTarget={listBlurTarget}
            style={[
              Platform.OS === "ios" ? styles.frostedBackdrop : styles.frostedBackdropFallback,
              frostedBackdropHeight,
            ]}
          />
          {/* Android: the blur alone reads as a light grey slab on the black list (Seeker,
              Pixel); a dark veil over it keeps the frost and the page's tone. */}
          {Platform.OS === "android" && (
            <View
              pointerEvents="none"
              style={[
                styles.frostedBackdropFallback,
                frostedBackdropHeight,
                styles.androidFrostVeil,
              ]}
            />
          )}
          <View style={[orbsContentPadding, orbsContentTail]}>
            <FolderStrip
              folders={foldersPresent ? folders : []}
              activeFolderId={activeFolderId}
              topSpacing={folderStripTopSpacing}
              unreadFolderIds={unreadFolderIds}
              hasUnreadAnywhere={hasUnreadAnywhere}
              onSelect={setActiveFolderId}
              onLongPressFolder={f => {
                // Rename, Reorder and Delete. There is no "empty the folder" —
                // deleting already unfiles everything in it, and offering both
                // would invite the reading that delete does NOT. Reorder appears
                // only when there are at least two folders to put in order.
                showAlert(f.name, undefined, [
                  {
                    text: "Rename",
                    onPress: () => {
                      setFolderMenu(f);
                      setFolderPromptVisible(true);
                    },
                  },
                  ...(folders.length > 1
                    ? [{ text: "Reorder folders", onPress: () => setFolderReorderOpen(true) }]
                    : []),
                  {
                    text: "Delete folder",
                    style: "destructive",
                    onPress: () => {
                      // Confirmed, because it takes the folder AND unfiles every
                      // conversation in it. Nothing is lost — the chats are all
                      // still in All — but the arrangement is, and that is what
                      // the person spent time on.
                      showAlert(
                        `Delete "${f.name}"?`,
                        "The conversations stay — they go back to All.",
                        [
                          { text: "Cancel", style: "cancel" },
                          {
                            text: "Delete",
                            style: "destructive",
                            onPress: () => {
                              if (activeFolderId === f.folder_id) setActiveFolderId(null);
                              void deleteFolder(f.folder_id);
                            },
                          },
                        ],
                      );
                    },
                  },
                  { text: "Cancel", style: "cancel" },
                ]);
              }}
            />
            {topBubbles.length > 0 && (
              <GroupChatsSection
                groupChats={topBubbles}
                onGroupPress={handleChatPress}
                onMute={handleMute}
                onUnmute={handleUnmute}
                onPin={pinInView}
                onUnpin={unpinInView}
                onDelete={id => onDeleteConversation(id, true)}
                onMoveToFolder={foldersPresent ? setFolderPickerFor : undefined}
                onRemoveFromFolder={activeFolder ? removeFromFolder : undefined}
                folderedIds={folderedIds}
                topSpacing={orbsTopSpacing}
                viewPinned={activeFolder ? folderPinned : undefined}
              />
            )}
          </View>
        </View>
      )}

      <NetworkStatusDrawer
        visible={isNetworkDrawerVisible}
        onClose={closeNetworkDrawer}
        location={locationText}
      />

      {/* User Search Modal for Group Creation - Friends Only */}
      {/* OPTIMIZATION: Only mount when visible to avoid unnecessary hook instances */}
      {isUserSearchModalVisible && (
        <NewGroupMemberPicker
          userId={userId || ""}
          onClose={() => !isCreatingConversation && setIsUserSearchModalVisible(false)}
          isLoading={isCreatingConversation}
          onSelectUsers={async selectedUsers => {
            await handleSelectUsers(selectedUsers);
            // Close user search modal - CreateGroupModal will open if multiple users selected
            setIsUserSearchModalVisible(false);
          }}
        />
      )}

      {/* Create Group Modal — opens directly from FAB, no preselected members */}
      <CreateGroupModal
        visible={isCreateGroupModalVisible || pendingGroupUsers.length > 0}
        onClose={() => {
          setIsCreateGroupModalVisible(false);
          clearPendingGroupUsers();
        }}
        selectedUsers={pendingGroupUsers}
        onGroupCreated={() => {
          setIsCreateGroupModalVisible(false);
          clearPendingGroupUsers();
          handleRefresh();
        }}
      />

      {/* Public Groups Modal - browse & request to join public groups */}
      <PublicGroupsModal
        visible={isDiscoverGroupsVisible}
        onClose={() => setIsDiscoverGroupsVisible(false)}
      />

      {/* Shadow backdrop from top - shorter when no orbs */}
      <LinearGradient
        colors={["rgba(0, 0, 0, 0.75)", "rgba(0, 0, 0, 0.45)", "transparent"]}
        locations={[0, 0.4, 1]}
        style={
          topBubbles.length > 0
            ? Platform.OS === "android"
              ? styles.headerBackdropAndroid
              : styles.headerBackdropIos
            : Platform.OS === "android"
              ? styles.headerBackdropAndroidCompact
              : styles.headerBackdropIosCompact
        }
        pointerEvents="none"
      />

      {/* Shadow backdrop from bottom */}
      <LinearGradient
        colors={["transparent", "rgba(0, 0, 0, 0.45)", "rgba(0, 0, 0, 0.75)"]}
        locations={[0, 0.4, 1]}
        style={Platform.OS === "android" ? styles.footerBackdropAndroid : styles.footerBackdropIos}
        pointerEvents="none"
      />

      {/* Floating Header - content scrolls behind */}
      <GlassHeader
        title="Chats"
        showLocationStatus={true}
        locationText={locationText}
        onLocationPress={openNetworkDrawer}
        floating={true}
      />

      {isSearching && displayMainList.length === 0 && (
        <SearchNoResults query={appliedSearchQuery} topInset={dynamicTopPadding} />
      )}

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

      <TransferOwnershipModal {...groupExit.transferModal} theme={theme} />

      {/* One modal for create AND rename: they are the same question
          asked about a different subject, and two would be two places for the
          validation to drift. `folderMenu` being set means rename. */}
      {/* Candidates are drawn from the UNFILTERED lists — pinned included, since
          a pinned chat belongs to a folder like any other — minus whatever is
          already in this one. Filing a chat that sits in another folder moves
          it, which is the only thing "one chat, one folder" can mean. */}
      <FolderAddModal
        visible={folderAddOpen && activeFolder !== null}
        folderName={activeFolder?.name ?? ""}
        currentUserId={userId || undefined}
        candidates={folderAddCandidates}
        onClose={() => setFolderAddOpen(false)}
        onConfirm={ids => {
          setFolderAddOpen(false);
          const folderId = activeFolder?.folder_id;
          if (!folderId) return;
          void (async () => {
            try {
              // ONE transaction for the whole selection, not one per chat. The
              // database has a single write connection with a serial queue, so a
              // loop waited behind the sync stream once per conversation — which
              // is what made filing a handful of chats visibly slow on a poor
              // connection, where that queue is busiest.
              await assignFolderMany(ids, folderId);
            } catch (err) {
              showAlert(
                "Couldn't add",
                formatUserError(
                  humanizeError(err, {
                    message: "Couldn't add those chats. Try again.",
                    code: "FOLDER-003",
                    retryable: true,
                  }),
                ),
              );
            }
          })();
        }}
      />

      <FolderPickerModal
        visible={folderPickerFor !== null}
        folders={folders}
        selectedFolderId={folderPickerFor ? (folderOf.get(folderPickerFor) ?? null) : null}
        onClose={() => setFolderPickerFor(null)}
        onSelect={folderId => {
          const conversationId = folderPickerFor;
          setFolderPickerFor(null);
          if (!conversationId) return;
          void assignFolder(conversationId, folderId).catch(err => {
            showAlert(
              "Couldn't move",
              formatUserError(
                humanizeError(err, {
                  message: "Couldn't move the chat. Try again.",
                  code: "FOLDER-002",
                  retryable: true,
                }),
              ),
            );
          });
        }}
      />

      {/* The order is saved once, on Done. A failed save keeps the
          sheet open with the arrangement intact, so the user can simply try
          again instead of dragging everything back into place. */}
      <FolderReorderModal
        visible={folderReorderOpen}
        folders={folders}
        onClose={() => setFolderReorderOpen(false)}
        onSave={async orderedFolderIds => {
          try {
            await reorderFolders(orderedFolderIds);
            setFolderReorderOpen(false);
          } catch (err) {
            showAlert(
              "Couldn't save",
              formatUserError(
                humanizeError(err, {
                  message: "Couldn't save the folder order. Try again.",
                  code: "FOLDER-005",
                  retryable: true,
                }),
              ),
            );
          }
        }}
      />

      <FolderNameModal
        visible={folderPromptVisible}
        initialName={folderMenu?.name ?? ""}
        onClose={() => {
          setFolderPromptVisible(false);
          setFolderMenu(null);
        }}
        onSubmit={async name => {
          setFolderPromptVisible(false);
          const editing = folderMenu;
          setFolderMenu(null);
          try {
            if (editing) await renameFolder(editing.folder_id, name);
            else await createFolder(name);
          } catch (err) {
            showAlert(
              "Couldn't save",
              formatUserError(
                humanizeError(err, {
                  message: "Couldn't save the folder. Try again.",
                  code: "FOLDER-001",
                  retryable: true,
                }),
              ),
            );
          }
        }}
      />

      <UpgradeRequiredModal
        visible={upgradeReason !== null}
        reason={upgradeReason ?? "folders"}
        onClose={() => setUpgradeReason(null)}
      />
    </View>
  );
}
