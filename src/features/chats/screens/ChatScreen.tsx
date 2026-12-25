/**
 * Chat Screen
 * Single chat/direct message screen with room tab switching support
 *
 * Architecture:
 * - Single render tree with consistent ImageBackground
 * - All content states (loading, empty, messages) rendered inside animated container
 * - Room switching uses fade animation - content changes while invisible
 */

import { dismissNtfyConversationNotifications } from "anchat-ntfy";
import { dismissOpenedChatNotifications } from "@/services/readChatNotifications";
import { useSuspendedComposer } from "@/presentation/hooks/useAccountSuspension";
import { SUSPENDED_COMPOSER_TEXT } from "@/features/reports/suspensionText";
import { useThisDeviceStop } from "@/presentation/hooks/useThisDeviceStop";
import { useGroupLeaving } from "@/presentation/hooks/useGroupLeaving";
import { PRIVATE_GROUP_LEAVING_COPY } from "@/shared/privateGroupCopy";
import { useActiveConversation } from "@/contexts/ActiveConversationContext";
import { useMessageRequestsContext } from "@/contexts/MessageRequestsContext";
import type { Message } from "@/db/types";
import type { DecryptedMessage } from "@/presentation/hooks/useMessages.types";
import {
  useChatPresence,
  useConversation,
  useSpaceLiveBadge,
  useUnreadMentions,
} from "@/presentation/hooks";
import { ChatBackground } from "../backgrounds/ChatBackground";
import { PushNotificationService } from "@/services/PushNotificationService";
import { useTheme } from "@/ui/theme";
import { ChatHeader } from "@/ui/ChatHeader/ChatHeader";
import {
  SAFETY_BANNER_HEIGHT,
  SafetyNumberBanner,
  useSafetyNumberBannerVisible,
} from "../components/SafetyNumberBanner";
import { EncryptionNotice } from "../components/EncryptionNotice";
import { ChatProtectionSheet } from "../components/ChatProtectionSheet";
import {
  ChatInput,
  type ChatInputHandle,
  type MessageSendOutcome,
  type PendingAttachment,
} from "@/ui/ChatInput/ChatInput";
import { MessageEditor } from "@/ui/ChatInput/MessageEditor";
import { ReactionNotification } from "@/ui/ReactionNotification/ReactionNotification";
import { MentionNotification } from "@/ui/MentionNotification/MentionNotification";
import { DateSeparator } from "@/ui/DateSeparator";
import { UnreadSeparator } from "@/ui/UnreadSeparator";
// IconSymbol moved to ChatScrollDownButton component
import { MessageBubble } from "@/ui/MessageBubble/MessageBubble";
import { ChatSkeleton } from "@/features/chats/components/ChatSkeleton/ChatSkeleton";
import { PinnedMessageBanner } from "@/ui/PinnedMessageBanner";
import { usePinnedMessages } from "@/presentation/hooks/usePinnedMessages";
import { useQuotedMessages } from "@/presentation/hooks/useQuotedMessages";
import { replyQuoteFor, sameQuote, type ReplyQuote } from "@/presentation/hooks/quotedMessages";
import { pinIndexForPosition } from "@/features/chats/pinnedBannerPosition";
import { jumpLanding, type JumpAnchor } from "@/features/chats/jumpViewPosition";
import { useLinkHandler } from "@/features/browser/hooks/useLinkHandler";
import { GlassContainer, IconSymbol } from "@/ui";
import { Pressable } from "react-native";
import { Spinner } from "@/ui/motion";
import { PrivateTextInput } from "@/ui/PrivateTextInput";
import { MessageContextMenu } from "@/ui/MessageContextMenu";
import { RoomSlider } from "@/ui/RoomSlider/RoomSlider";
import { SelectionActionBar } from "@/ui/SelectionActionBar";
import { getMessagesWithDateSeparators, MessageWithDateSeparator } from "@/shared/dateHelpers";
import { useAuthUser } from "@/shared/hooks";
import { knownPeerName, peerDisplayName } from "@/shared/formatters/userDisplay";
import {
  canDeleteMessage,
  type ConversationType,
  type ParticipantRole,
} from "@/shared/messageHelpers";
import { composerSlot, mayPostInRoom } from "@/shared/roomPosting";
import { useKeyboardHeight } from "@/shared/hooks/useKeyboardHeight";
import { ComposerLift } from "../components/ComposerLift";
import { ReadOnlyRoomBar } from "../components/ReadOnlyRoomBar";
import { Stack, useLocalSearchParams, useFocusEffect } from "expo-router";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { startOneToOneCall } from "@/features/calls/startOneToOneCall";
import { exitToTabs } from "@/shared/navigation/exitToTabs";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  FlatList,
  ImageBackground,
  Platform,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
  Keyboard,
} from "react-native";
import type { ViewToken } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { showAlert } from "@/shared/alert";
import {
  humanizeError,
  doorsNotReady,
  formatUserError,
  isDoorsNotReady,
  humanizeSendMessageError,
  humanizeUploadError,
} from "@/shared/errorMessages";
import * as Haptics from "expo-haptics";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import {
  HistoryOpeningsContext,
  useHistoryOpeningsOfList,
} from "@/presentation/hooks/historyOpenings";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { sendParkedNow } from "@/core/use-cases/messages/sendParkedNow";
import { topicSyncedEvent } from "@/infrastructure/sync/SyncEngine";
import { freshReader } from "@/infrastructure/sync/deviceOnlyConversation";
import { seqDomainOf, type SeqDomain } from "@/presentation/hooks/messageWindow";
import { KeyboardController } from "react-native-keyboard-controller";
import Animated, {
  useSharedValue,
  withRepeat,
  withTiming,
  Easing,
  useAnimatedStyle,
  runOnJS,
} from "react-native-reanimated";
import { Dimensions } from "react-native";

const SCREEN_WIDTH = Dimensions.get("window").width;

/**
 * Breathing room between the pinned banner and the first message under it.
 *
 * Stated, rather than left over. The clearance used to be a flat 52 against a
 * banner about 45 tall, so the gap was seven points of over-reservation that
 * nobody chose — and that would have silently become zero, or negative, the
 * first time the banner grew.
 */
const PINNED_BANNER_GAP = 8;

/**
 * Used for exactly one frame: the list renders before the banner has reported
 * its height, and starting underneath it would be a visible jolt. Close to what
 * the banner measures, so the correction is not seen either.
 */
const PINNED_BANNER_FALLBACK_HEIGHT = 45;

import { ChatScrollDownButton } from "../components/ChatScrollDownButton";
import {
  COMPOSER_OVERLAP,
  FLOATING_BUTTON_SIZE,
  FLOATING_BUTTON_GAP,
  FLOATING_BUTTON_STACK_OFFSET,
  FLOATING_BUTTON_BASE_BOTTOM,
  MESSAGE_LIST_BOTTOM_PADDING,
} from "../components/floatingButtonsLayout";
import { ChatToast } from "../components/ChatToast";
import {
  useChatScreenshotGuard,
  acquireScreenCaptureBlock,
  releaseScreenCaptureBlock,
} from "@/features/screenshotBlock";
import { useBlockStatus } from "../hooks/useBlockStatus";
import { useChatFlow } from "../hooks/useChatFlow";
import { useComposerLinkPreview } from "../hooks/useComposerLinkPreview";
import { useConversationsContext } from "@/contexts/ConversationsContext";
import { useChatHeader } from "../hooks/useChatHeader";
import { usePeerDeviceWait } from "@/presentation/hooks/usePeerDeviceWait";
import { useChatScroll } from "../hooks/useChatScroll";
import { useUnreadAnchor } from "../hooks/useUnreadAnchor";
import { logger } from "@/infrastructure/logger";
import { lockStanding } from "@/shared/presenceGate";
import { appActivity } from "@/features/chats/appActivity";
import { OnScreenReader } from "@/features/chats/onScreenRead";
import { useChatScrollTracking } from "../hooks/useChatScrollTracking";
import { useChatPresenceTracking } from "../hooks/useChatPresenceTracking";
import { headerPresenceStatus, useNowTick } from "@/presentation/hooks/presenceFreshness";
import { useChatSubscriptions } from "../hooks/useChatSubscriptions";
import { useConversationParticipant } from "../hooks/useConversationParticipant";
import { useChatProtectionKind } from "../hooks/useChatProtectionKind";
import { useMessageContextMenu } from "../hooks/useMessageContextMenu";
import { useSenderTiers } from "../hooks/useSenderTiers";
import {
  useSendWithAttachments,
  type AttachmentContentType,
} from "../hooks/useSendWithAttachments";
import { StorageQuotaExceededError } from "@/core/use-cases/attachments/storageQuota";
import { useGroupRooms } from "../hooks/useGroupRooms";
import { useMessageSelection } from "../hooks/useMessageSelection";
import { useChatMessageJump } from "../hooks/useChatMessageJump";
import { useConversationSearch } from "../hooks/useConversationSearch";
import { ChatSearchResults } from "../components/ChatSearchResults";
import { useViewportSeenTracking } from "../hooks/useViewportSeenTracking";
import { consumePendingRoomSelection } from "@/state/stores/pendingRoomSelection";
import { consumePendingChatSearchOpen } from "@/state/stores/pendingChatSearchOpen";
import { PendingRequestSection } from "../components/PendingRequestSection";
import { createStyles } from "./ChatScreen.styles";

// Content state types for cleaner rendering logic
type ContentState =
  | { type: "initial-loading" }
  | { type: "not-found" }
  | { type: "empty" }
  | { type: "messages" }
  | { type: "transitioning" };

/** The chat list's render budget: rows first, rows per batch, screens kept around. */
const CHAT_LIST_INITIAL_ROWS = 15;
const CHAT_LIST_BATCH_ROWS = 8;
const CHAT_LIST_WINDOW_SCREENS = 9;

/** The window `chat.open_renders` counts an open's renders in. */
const OPEN_RENDERS_WINDOW_MS = 3000;

export default function ChatScreen() {
  const {
    id,
    messageId: targetMessageId,
    roomConversationId: initialRoomConversationId,
  } = useLocalSearchParams<{ id: string; messageId?: string; roomConversationId?: string }>();
  const router = useGuardedRouter();
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();

  // Copied toast state
  const [showCopied, setShowCopied] = useState(false);
  // Saved to photos toast state
  const [showSaved, setShowSaved] = useState(false);

  const { handleLinkPress, handleLinkLongPress } = useLinkHandler({
    onCopied: () => {
      setShowCopied(true);
      setTimeout(() => setShowCopied(false), 2000);
    },
  });
  const { userId } = useAuthUser();
  const { setActiveConversationId } = useActiveConversation();
  const { keyboardHeight } = useKeyboardHeight();
  const styles = useMemo(() => createStyles(theme), [theme]);

  // Track messages being deleted (for animated deletion)
  const [deletingMessageIds, setDeletingMessageIds] = useState<Set<string>>(new Set());

  // ===========================================
  // ROOM SWITCHING STATE
  // ===========================================

  // Active room: null = General (main group), string = room's conversation_id
  // Initialize with URL param if coming from push notification (avoids transition flicker)
  const [activeRoomConversationId, setActiveRoomConversationId] = useState<string | null>(
    initialRoomConversationId || null,
  );

  // Adopt the room a push tap navigated to, when it arrives at a screen that is
  // ALREADY open and therefore never remounts to read the initial state above.
  //
  // This used to be moot: a tap replaced the top route and pushed a fresh chat
  // screen, so the room came in through a new mount. Now the tap returns to the
  // open screen and updates its params instead (one live chat per conversation
  // rather than a growing pile of them), so the navigation has to be applied
  // here or it is silently dropped.
  //
  // ABSENCE OF THE PARAM IS PART OF THE INTENT, not a reason to skip: a push
  // for a General message carries no room, and answering it while sitting in a
  // room must return to General. Only setting the room when one is present left
  // that direction stuck in the room, looking at a conversation the target
  // message is not in.
  //
  // Keyed on the PAIR (room, messageId) — which together ARE the navigation.
  // Not on the room alone: General→room→General all carry no room, so the room
  // param can be unchanged across two different navigations while the message
  // says plainly that a new one happened. And not on every render either: an
  // in-chat room switch moves the state and leaves the params alone, so it must
  // never be overridden. Same signal the jump below already resets on.
  useEffect(() => {
    setActiveRoomConversationId(initialRoomConversationId || null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- targetMessageId is the navigation token, not a value read here
  }, [initialRoomConversationId, targetMessageId]);

  // Animation state
  const slideAnim = useSharedValue(0);
  const contentOpacity = useSharedValue(1);
  const isAnimatingRef = useRef(false);

  // LIVE badge pulsing animation
  const liveDotOpacity = useSharedValue(0.5);

  // Track first load to show skeleton only once
  const hasEverLoadedRef = useRef(false);

  // Room transition state for showing skeleton during switch
  const [isTransitioning, setIsTransitioning] = useState(false);
  const prevEffectiveConversationIdRef = useRef<string>("");

  // Delayed empty state - only show "No messages yet" after delay
  const [canShowEmptyState, setCanShowEmptyState] = useState(false);

  // Effective conversation ID (room or main group)
  const effectiveConversationId = activeRoomConversationId || id || "";

  // ===========================================
  // DATA LOADING
  // ===========================================

  const {
    messages,
    isLoading,
    loadMoreMessages,
    loadNewer,
    showAroundMessage,
    showFromSeq,
    returnToLatest,
    olderFillFailed,
    newerEdge,
    isLive,
    viewEpoch,
    windowFloorSeq,
    heldRanges,
    onScreenRead,
    refreshConversation,
    conversation,
    currentUser,
    sendMessage,
    addLocalOptimisticMessage,
    updateOptimisticMessage,
    removeOptimisticMessage,
    handleReaction,
    deleteMessage,
    deleteMultipleMessages,
    editMessage,
    sendAgain,
    hasMore,
    unreadReactions,
    unreadReactionCount: unreadCount,
    markReactionsAsSeen,
  } = useChatFlow(effectiveConversationId);
  // How many times the screen renders in the first seconds of an open: counted on
  // every render, said once per chat a few seconds after it opened. Measurement only.
  const openRenders = useRef({ chat: "", count: 0, startedAt: 0 });
  if (openRenders.current.chat !== effectiveConversationId) {
    openRenders.current = { chat: effectiveConversationId, count: 0, startedAt: Date.now() };
  }
  openRenders.current.count += 1;
  useEffect(() => {
    if (!effectiveConversationId) return;
    const t = setTimeout(() => {
      logger.info("chat.open_renders", {
        renders: openRenders.current.count,
        within_ms: OPEN_RENDERS_WINDOW_MS,
      });
    }, OPEN_RENDERS_WINDOW_MS);
    return () => clearTimeout(t);
  }, [effectiveConversationId]);

  // Message multi-select for bulk delete
  const {
    isSelectionMode,
    selectedMessageIds,
    selectedCount,
    enterSelectionMode,
    exitSelectionMode,
    toggleMessageSelection,
    selectAll,
    isMessageSelected,
  } = useMessageSelection();

  // Messages with date separators
  // (Using local hook data to ensure reactivity)

  // Main group conversation (for header when viewing a room)
  // Also provides participantRoles (eliminates separate useGroupMembers query)
  const {
    conversation: groupConversation,
    participants,
    participantRoles,
    loading: conversationLoading,
    updateConversation,
  } = useConversation({
    conversationId: id || "",
    userId: userId || "",
  });

  // The group's live Space (LIVE in the header), from the local DB.
  const liveSpace = useSpaceLiveBadge(id);
  const hasActiveCall = !!liveSpace;

  // Start pulsing animation when there's an active call
  useEffect(() => {
    if (hasActiveCall) {
      liveDotOpacity.value = withRepeat(
        withTiming(1, { duration: 800, easing: Easing.inOut(Easing.ease) }),
        -1,
        true,
      );
    } else {
      liveDotOpacity.value = 0.5;
    }
  }, [hasActiveCall, liveDotOpacity]);

  const liveDotAnimatedStyle = useAnimatedStyle(() => ({
    opacity: liveDotOpacity.value,
  }));

  // Handle rejoining an active group call
  const handleRejoinCall = useCallback(() => {
    if (!liveSpace || !id) return;
    router.navigate({
      pathname: "/call/[id]" as any,
      params: { id, callType: "GROUP_VIDEO", rejoin: "true", callId: liveSpace.space_id },
    });
  }, [liveSpace, router, id]);

  // Current user's role in the group (for delete permissions)
  const currentUserRole = useMemo((): ParticipantRole | undefined => {
    if (!userId || !participantRoles.size) return undefined;
    return participantRoles.get(userId);
  }, [userId, participantRoles]);

  // ===========================================
  // ROOM & GROUP DATA
  // ===========================================

  // Header conversation = the MAIN conversation (route `id`), from a single
  // reactive source: useConversation's warm/DB load (`groupConversation`), with
  // the in-memory ConversationsContext list as the synchronous cold-open seed
  // (same data the chat list renders, reconciled via `conversations_changed`).
  // Both are about `id` — NOT useChatFlow's `conversation`, which tracks the
  // EFFECTIVE (room) conversation and would be the wrong thing to show here.
  const { conversations: listConversations } = useConversationsContext();
  const listConversation = useMemo(
    () => listConversations.find(c => c.conversation_id === id) ?? null,
    [listConversations, id],
  );
  const displayConversation = groupConversation || listConversation;

  // SINGLE readiness predicate for "this conversation genuinely isn't here".
  // Both async loaders must have settled: useChatFlow (messages → isLoading +
  // conversation) AND useConversation (the JOIN → conversationLoading +
  // groupConversation/displayConversation). ANDing only ONE of them caused the
  // brand-new-group race (duplicate-tabs bug). Derived once and consumed by the
  // contentState memo + the single navigate-away effect so the two sites can
  // never disagree.
  const conversationUnavailable =
    !isLoading && !conversationLoading && !conversation && !displayConversation;
  const isGroupChat = displayConversation?.conversation_type === "GROUP";
  // A public group, or a room of one (its messages are the server's: archive):
  // closed while the account is suspended. A
  // private group's messages are deposits and stay open.
  const suspendedHere = useSuspendedComposer(userId, displayConversation?.conversation_id);

  // Conversation type for permission checks
  const conversationType = useMemo((): ConversationType | undefined => {
    return displayConversation?.conversation_type as ConversationType | undefined;
  }, [displayConversation?.conversation_type]);

  // ===========================================
  // SUPPORTING HOOKS
  // ===========================================

  const { otherUserStatus, otherUserLastSeen } = useChatPresence({
    conversationId: id || "",
    currentUserId: userId || "",
    participants,
    isDirect: displayConversation?.conversation_type === "DIRECT",
  });

  // Wall-clock tick so the header's online/offline derivation re-evaluates as
  // last_seen ages (Presence Layer 2 — see the header status arg below).
  const presenceNowMs = useNowTick();

  // Track when the other user was last seen (for accurate "last seen" display)
  // No "in this chat now" signal exists: the room ping told
  // the server who sat in which chat. Presence is the door poll's alone.
  const { effectiveLastSeen } = useChatPresenceTracking({
    isOtherUserInChat: false,
    otherUserStatus: otherUserStatus ?? undefined,
    otherUserLastSeen,
  });

  // Pinned messages for THIS (effective/room) conversation. Per-room
  // scope is automatic — effectiveConversationId is the room's own CHANNEL id.
  const {
    pins: pinnedMessages,
    pinMessage: pinMessageAction,
    unpinMessage: unpinMessageAction,
  } = usePinnedMessages({
    conversationId: effectiveConversationId,
    currentUserId: userId || "",
  });
  // Who may pin/unpin: DM → either party; GROUP/room → OWNER/ADMIN (the server
  // enforces the same gate — this only shapes the menu). Server IsAdmin also
  // resolves a room's parent-group governance.
  const canPinMessages = useMemo(() => {
    if (conversationType === "DIRECT") return true;
    return currentUserRole === "OWNER" || currentUserRole === "ADMIN";
  }, [conversationType, currentUserRole]);
  const isMessagePinned = useCallback(
    (messageId?: string): boolean =>
      !!messageId && pinnedMessages.some(p => p.messageId === messageId),
    [pinnedMessages],
  );
  // Helper to check if user can delete a specific message
  const canUserDeleteMessage = useCallback(
    (message: Message): boolean => {
      if (!userId) return false;
      return canDeleteMessage(message, userId, conversationType, currentUserRole);
    },
    [userId, conversationType, currentUserRole],
  );

  const memberCounts = useMemo(() => {
    if (!isGroupChat || participants.length === 0) return { total: 0 };

    // Filter out "System" user and count remaining members
    const realParticipants = participants.filter(p => p.display_name !== "System");
    return { total: realParticipants.length };
  }, [isGroupChat, participants]);

  // Show all messages including those with decryption errors
  // Messages with decrypt_error will show a placeholder in MessageBubble
  const visibleMessages = useMemo(() => {
    return messages;
  }, [messages]);

  // Open-time measurement: mount → the first frame that has anything to show.
  // Pairs with messages.window_read from useMessages, which reports the query
  // and decrypt inside this span. Whatever is left over is navigation and
  // React's own work — and that leftover is the part nobody has ever named,
  // because the ticket's 550-850ms figure came from SUBTRACTING the parts we
  // did know rather than measuring any of them. Fires once per screen.
  const mountedAtRef = useRef(performance.now());
  const paintedRef = useRef(false);
  useEffect(() => {
    if (paintedRef.current || visibleMessages.length === 0) return;
    paintedRef.current = true;
    logger.info("chat.first_window_painted", {
      ms: Math.round(performance.now() - mountedAtRef.current),
      count: visibleMessages.length,
      // Present only on a push/deep-link open — the scenario this measures.
      deepLink: !!targetMessageId,
    });
  }, [visibleMessages.length, targetMessageId]);

  // The WHOLE window is still waiting for the group key to sync (a
  // freshly joined/invited member whose share is in flight). When nothing can be
  // decoded yet, show one simple centered spinner ("Loading messages…") instead
  // of a screen full of locked bubbles. Self-heals — applyGroupKeyCreated re-emits
  // messages_changed the moment the share lands, so this flips to false and the
  // real messages render. (A MIXED window — some decoded, a few pending — keeps
  // the subtle per-bubble skeleton so real messages still show.)
  const allPendingDecrypt = useMemo(
    () =>
      messages.length > 0 &&
      messages.every(m => (m as { decrypt_pending?: boolean }).decrypt_pending),
    [messages],
  );

  // Scroll tracking for scroll-to-bottom button
  const {
    showScrollToBottom,
    shouldShowScrollButton,
    newMessagesCount,
    handleScroll: onScrollPositionChange,
    isKeyboardOpen,
  } = useChatScrollTracking({
    messages: visibleMessages,
    currentUserId: userId ?? undefined,
    keyboardHeight,
    isLive,
    conversationId: effectiveConversationId,
  });

  // Messages with date separators
  // "New messages" divider. The boundary is the participant's read cursor —
  // last_read_message_id, the single canonical "read up to here" pointer
  // (there is no last_read_at field in the read path; the cursor's position and
  // each message's `created_seq` — both assigned by the server, migrations
  // 0067/0068 — are the only read-state axis) — captured ON OPEN before markAsRead moves it
  // (see the focus effect). markAsRead advances the cursor to the NEWEST
  // message (including the user's own), so a conversation viewed/replied-to to
  // the bottom has its cursor AT the bottom and shows no divider next open. The
  // anchor is computed ONCE per open and FROZEN: it's a snapshot of "where you
  // left off" at open time, so messages that arrive while you're actively
  // viewing pile below it (newest-at-bottom) instead of pushing the divider
  // around — the standard unread-divider behaviour. The open auto-scrolls to it (see the
  // auto-scroll effect). The cursor's position is read DIRECTLY from the
  // participant row (the cursor message is routinely outside the loaded window,
  // and on a new device not on it at all), and each incoming message's position
  // is compared to it — server-assigned on both sides, so no clock of any
  // reader or sender enters into it.
  //
  // Resolution lives in useUnreadAnchor: ONE query for the cursor and the
  // cursor row's sent_at, behind a static import, instead of two effects each
  // behind its own dynamic import feeding the other. Same behaviour, three
  // fewer commits before the divider can exist.
  const hasScrolledToUnreadRef = useRef(false);
  // True while the non-animated unread positioning is in flight — so the
  // FlatList's onScrollToIndexFailed retry stays non-animated too (the unread
  // open must NOT animate; the jump UX for reactions/mentions does).
  const unreadScrollPendingRef = useRef(false);
  // Set on the first user-initiated drag. Gates the "read the last message →
  // hide divider" clear so the programmatic open positioning never triggers it.
  const unreadUserScrolledRef = useRef(false);

  // Advancing the read cursor MUST wait for the boundary read, or it reads back
  // as "everything read" and the divider never appears. The hook calls this once
  // the boundary is resolved; the dependency used to be implicit in the order of
  // statements inside one async block.
  const onScreenReadRef = useRef(onScreenRead);
  useEffect(() => {
    onScreenReadRef.current = onScreenRead;
  }, [onScreenRead]);
  // Every read the screen infers from being on screen goes through this one
  // reader, which withholds it while App Lock covers the chat or the app is not
  // in front, and folds a
  // request into a read already in flight that covers it.
  const [onScreenReader] = useState(
    () =>
      new OnScreenReader({
        onScreen: () => onScreenReadRef.current?.() ?? null,
        standing: lockStanding,
        activity: appActivity,
        onFailed: err =>
          logger.warn("chat.mark_as_read_failed", {
            error: err instanceof Error ? err.message : String(err),
          }),
      }),
  );
  const handleBoundaryResolved = useCallback(() => {
    onScreenReader.request();
  }, [onScreenReader]);

  const { unreadAnchorId, dismissAnchor, boundaryResolved, boundary } = useUnreadAnchor({
    conversationId: effectiveConversationId,
    userId,
    visibleMessages,
    windowFloorSeq,
    onBoundaryResolved: handleBoundaryResolved,
  });

  const messagesWithSeparators = useMemo(() => {
    const base = getMessagesWithDateSeparators(visibleMessages);
    if (!unreadAnchorId) return base;
    const idx = base.findIndex(
      it => it.type === "message" && (it.data as Message)?.message_id === unreadAnchorId,
    );
    if (idx === -1) return base;
    // Inverted list: insert AFTER the oldest-unread message so the divider
    // renders directly ABOVE it (above the first unread message).
    const next = base.slice();
    next.splice(idx + 1, 0, { type: "unread_separator", data: null, key: "unread-separator" });
    return next;
  }, [visibleMessages, unreadAnchorId]);

  // Create a map of messages by ID for quick lookup (used for reply previews)
  const messagesById = useMemo(() => {
    const map = new Map<string, Message>();
    visibleMessages.forEach(msg => {
      if (msg.message_id) {
        map.set(msg.message_id, msg);
      }
    });
    return map;
  }, [visibleMessages]);

  // The quote of every reply on screen. The window holds ONE range,
  // and a reply to a message outside it used to draw no quote at all: the
  // original is read by id from the local database (`useQuotedMessages`), and a
  // message this device does not hold is a stub that still jumps to it. One
  // object per quoted id, stable while what it shows is, for the memoised rows.
  const quotedOutsideWindow = useMemo(() => {
    const ids = new Set<string>();
    for (const msg of visibleMessages) {
      const quoted = msg.reply_to_message_id;
      if (quoted && !messagesById.has(quoted)) ids.add(quoted);
    }
    return Array.from(ids).sort();
  }, [visibleMessages, messagesById]);
  const quotedOf = useQuotedMessages({
    conversationId: effectiveConversationId,
    viewerUserId: userId,
    missingIds: quotedOutsideWindow,
  });
  const replyQuotesRef = useRef(new Map<string, ReplyQuote>());
  const replyQuotes = useMemo(() => {
    const previous = replyQuotesRef.current;
    const map = new Map<string, ReplyQuote>();
    for (const msg of visibleMessages) {
      const quoted = msg.reply_to_message_id;
      if (quoted && !map.has(quoted)) {
        map.set(
          quoted,
          sameQuote(previous.get(quoted), replyQuoteFor(quoted, messagesById, quotedOf(quoted))),
        );
      }
    }
    replyQuotesRef.current = map;
    return map;
  }, [visibleMessages, messagesById, quotedOf]);

  // Handle room/conversation transitions - show skeleton during switch
  useEffect(() => {
    if (
      prevEffectiveConversationIdRef.current &&
      prevEffectiveConversationIdRef.current !== effectiveConversationId
    ) {
      // Switching rooms - show skeleton, hide empty state
      setIsTransitioning(true);
      hasEverLoadedRef.current = false;
      setCanShowEmptyState(false);
    }
    prevEffectiveConversationIdRef.current = effectiveConversationId;
  }, [effectiveConversationId]);

  // HAVE WE ASKED THE SERVER ABOUT THIS CONVERSATION, AND BEEN ANSWERED?
  //
  // "No messages yet" is a claim about the conversation, and we may only make
  // it once we know. It was said to a member who had just joined a group full
  // of them, because the local query had returned zero while the first pull
  // was still in flight.
  //
  // The signal is a COMPLETED pull, not a moved cursor. Those differ for
  // exactly one case and it is the one that matters: a conversation with no
  // events yet. Waiting for the cursor would leave a freshly created room —
  // which has nothing to say until someone speaks in it — showing a loader
  // with no end, which is worse than the wrong empty state it replaced.
  //
  // The 1.5s delay below stays as the settling pause for the rest; it is a
  // guess about how long a network takes, and a guess is what was wrong here.
  const [topicSynced, setTopicSynced] = useState(false);
  const topicInfra = useInfra();
  // The history's openings, heard once by the list and handed to its attachment rows.
  const historyOpenings = useHistoryOpeningsOfList();
  useEffect(() => {
    if (!effectiveConversationId) return;
    // No infra (not built yet, or torn down): leaving this false keeps the
    // loader up, which is the honest state: we have not asked anyone anything.
    if (!topicInfra) {
      setTopicSynced(false);
      return;
    }
    const topic = `conversation/${effectiveConversationId}`;
    setTopicSynced(topicInfra.syncEngine.hasSyncedTopic(topic));
    return topicInfra.emitter.on(topicSyncedEvent(topic), () => setTopicSynced(true));
  }, [effectiveConversationId, topicInfra]);

  // A CONVERSATION THIS ACCOUNT CREATED AND THE SERVER HAS NOT YET HEARD OF. The pull above can never complete for it: the server holds
  // nothing of the conversation, and offline there is no one to ask. "Not
  // answered yet" and "exists only here" are different facts, and the second
  // one is already known on the device: the creation is in the outbox,
  // unsettled. Then there is nothing to wait for, and "No messages yet" is true.
  //
  // Read once per conversation, and again whenever the outbox changes (a
  // creation queued in the same breath as this screen opening, or a row
  // settling): no timer.
  const [creationUnsettled, setCreationUnsettled] = useState(false);
  useEffect(() => {
    if (!effectiveConversationId || !topicInfra) {
      setCreationUnsettled(false);
      return;
    }
    let cancelled = false;
    const read = () => {
      topicInfra.outboxRepo
        .creationUnsettled(effectiveConversationId)
        .then(unsettled => {
          if (!cancelled) setCreationUnsettled(unsettled);
        })
        .catch(err => {
          logger.error("chat.creation_unsettled_read_failed", err, {
            conversationId: effectiveConversationId,
          });
        });
    };
    read();
    const off = topicInfra.emitter.on("outbox_changed", read);
    return () => {
      cancelled = true;
      off();
    };
  }, [effectiveConversationId, topicInfra]);

  // A DM HAS NO TOPIC TO WAIT FOR. Its only source is this
  // device's mailbox, which holds everything it will ever receive of it, so
  // what the device holds is all there is: "No messages yet" is true the moment
  // nothing is held, and a message that lands later replaces it. Waiting for
  // `topicSynced` kept an accepted, empty DM on the loading skeleton for good: no pull of `conversation/<dm>` ever completes.
  // Read once per conversation; `null` until read, and for a row not held yet.
  //
  // A row not held yet reads `null`, and the group's own landing (the chain applier commits the
  // row and emits `conversation_meta_changed`) must be read again: the domain is only read once
  // per conversation otherwise, and a private group that lands while its chat is open would
  // keep the skeleton for good, since no pull of a topic it does not have ever completes. The
  // re-read is the write connection's: the emit follows the commit that wrote the row.
  const [seqDomain, setSeqDomain] = useState<SeqDomain | null>(null);
  useEffect(() => {
    setSeqDomain(null);
    if (!effectiveConversationId || !topicInfra) return;
    let cancelled = false;
    const read = () => {
      freshReader(topicInfra.db)
        .get<{ conversation_id: string; seq_domain: string | null }>(
          `SELECT conversation_id, seq_domain FROM conversations WHERE conversation_id = ?`,
          [effectiveConversationId],
        )
        .then(conv => {
          if (!cancelled) setSeqDomain(conv ? seqDomainOf(conv) : null);
        })
        .catch(err => {
          logger.error("chat.seq_domain_read_failed", err, {
            conversationId: effectiveConversationId,
          });
        });
    };
    read();
    const off = topicInfra.emitter.on(`conversation_meta_changed:${effectiveConversationId}`, read);
    return () => {
      cancelled = true;
      off();
    };
  }, [effectiveConversationId, topicInfra]);

  // Delay showing "No messages yet" - only after 1.5 seconds of no messages
  const emptyIsKnown = topicSynced || creationUnsettled || seqDomain === "author";
  useEffect(() => {
    if (visibleMessages.length === 0 && !isLoading && emptyIsKnown && !canShowEmptyState) {
      const timer = setTimeout(() => {
        setCanShowEmptyState(true);
      }, 1500);
      return () => clearTimeout(timer);
    }
    // Reset when messages arrive
    if (visibleMessages.length > 0) {
      setCanShowEmptyState(false);
    }
  }, [visibleMessages.length, isLoading, emptyIsKnown, canShowEmptyState]);

  // Track when we've loaded messages and end transition
  useEffect(() => {
    if (visibleMessages.length > 0) {
      hasEverLoadedRef.current = true;
      // End transition when new messages arrive
      if (isTransitioning) {
        setIsTransitioning(false);
      }
    }
  }, [visibleMessages.length, isTransitioning]);

  // Timeout fallback to end transition for empty rooms
  // This allows "no messages yet" to show for genuinely empty rooms
  // while giving enough time for cache to load during room switches
  useEffect(() => {
    if (isTransitioning) {
      const timer = setTimeout(() => {
        // After delay, if still transitioning and no messages arrived, end transition
        // The second useEffect above will have already ended transition if messages arrived
        setIsTransitioning(false);
      }, 500);
      return () => clearTimeout(timer);
    }
  }, [isTransitioning]);

  const {
    rooms,
    refresh: refreshRooms,
    generalUnreadCount,
    generalUnreadReactionCount,
  } = useGroupRooms({
    groupConversationId: isGroupChat ? id || "" : "",
    currentUserId: userId || "",
    isAdmin: false,
  });

  // A room push deep-links to `/chat/<group>?roomConversationId=<room>` and
  // activeRoomConversationId is initialised to that room above — we KEEP it
  // optimistically and never fall back to General. A push targets a real room
  // someone just messaged, but on the FIRST push that room may not be in the
  // local DB yet (the wake syncs the room + message a beat later). The old
  // check reset to General on that transient miss (and, seeded from a warm
  // cache that predated the room, latched), so the first room push always
  // landed on General. Keeping the room means the strip + messages simply fill
  // in reactively as the sync lands (rooms_changed → useGroupRooms reloads;
  // the message arrives and the messageId jump then resolves). Header/strip
  // degrade gracefully (group header, no highlight) until the room syncs in.

  // Leave a room that was DELETED under us — back to General.
  //
  // The state is `activeRoomConversationId`; nothing ever reset it, so deleting
  // the room you are sitting in left you inside a room that no longer exists.
  // The strip updated (rooms_changed -> useGroupRooms reloads) but the screen
  // did not, and only backing out and re-entering fixed it — that remounts the
  // component and the initial state is null.
  //
  // ABSENCE IS NOT DELETION, which is why this is not the "room missing from
  // the list -> General" check described above. That check existed, broke the
  // first room push (the room has not synced yet on that path) and was removed
  // for it. The distinction: a room we have SEEN in the list and that then
  // disappears was deleted; one we have never seen may simply not have arrived.
  // The ref records only the former, so an unsynced push room is still kept.
  const seenActiveRoomRef = useRef(false);
  useEffect(() => {
    if (!activeRoomConversationId) {
      seenActiveRoomRef.current = false; // back on General; re-arm for the next room
      return;
    }
    if (rooms.some(r => r.conversation_id === activeRoomConversationId)) {
      seenActiveRoomRef.current = true;
      return;
    }
    if (seenActiveRoomRef.current) setActiveRoomConversationId(null);
  }, [rooms, activeRoomConversationId]);

  // NO ROOM PRE-WARM. Opening a group used to fire three concurrent
  // `listByConversation(limit: 30)` reads for the other rooms, described as a
  // "cheap warm-up of the SQLite query cache". It was neither cheap nor aimed
  // at the right cache.
  //
  // The read connection serializes its statements, so those three landed in
  // front of the one query the user was waiting for. Measured on a Pixel, same
  // conversation, same nine rows, same cache hits — the ONLY difference being
  // whether the read happened at mount (pre-warm running) or on a later
  // `users-changed` (not):
  //
  //   mount          messages_ms 1386
  //   users-changed  messages_ms  234
  //
  // Six times the latency on the visible read, spent on rooms that may never be
  // opened. And what it warmed was SQLite's PAGE cache: `listByConversation`
  // returns rows and drops them, so it does not populate the decrypt cache —
  // which is the one that actually makes switching rooms feel instant.
  //
  // Speculative work placed ahead of work someone is waiting for. If switching
  // rooms measurably regresses, the thing to warm is the decrypt cache, and we
  // will have the numbers to say so instead of assuming it.

  const selectedRoomId = useMemo(() => {
    if (!isGroupChat || !activeRoomConversationId) return null;
    const selectedRoom = rooms.find(room => room.conversation_id === activeRoomConversationId);
    return selectedRoom?.room_id || null;
  }, [isGroupChat, activeRoomConversationId, rooms]);

  // Whether this account may post where the screen is: a read-only room is its
  // GROUP's owner's and admins' (the role above is the group's, never the
  // room's). General and every other conversation are no room.
  const mayPostHere = useMemo(() => {
    if (!isGroupChat || !activeRoomConversationId) return true;
    const room = rooms.find(r => r.conversation_id === activeRoomConversationId) ?? null;
    return mayPostInRoom(room, currentUserRole);
  }, [isGroupChat, activeRoomConversationId, rooms, currentUserRole]);

  // ===========================================
  // ROOM SWITCHING ANIMATION
  // ===========================================

  const handleRoomSelect = useCallback(
    (roomConversationId: string | null) => {
      if (isAnimatingRef.current) return;
      if (roomConversationId === activeRoomConversationId) return;

      // Direction based on room indices
      const currentIndex = activeRoomConversationId
        ? rooms.findIndex(r => r.conversation_id === activeRoomConversationId) + 1
        : 0;
      const targetIndex = roomConversationId
        ? rooms.findIndex(r => r.conversation_id === roomConversationId) + 1
        : 0;
      const direction = targetIndex > currentIndex ? 1 : -1;

      isAnimatingRef.current = true;

      // Helper to reset animation flag (must be called via runOnJS from worklets)
      const resetAnimatingFlag = () => {
        isAnimatingRef.current = false;
      };

      // Helper to perform fade-in after state update
      const performFadeIn = () => {
        // Small delay to let React render new content
        requestAnimationFrame(() => {
          slideAnim.value = direction * SCREEN_WIDTH * 0.08;
          contentOpacity.value = withTiming(1, { duration: 200, easing: Easing.out(Easing.quad) });
          slideAnim.value = withTiming(
            0,
            { duration: 200, easing: Easing.out(Easing.cubic) },
            () => {
              "worklet";
              // Must use runOnJS to access JS refs from worklet
              runOnJS(resetAnimatingFlag)();
            },
          );
        });
      };

      // Phase 1: Fade out - use animation callback instead of setTimeout
      contentOpacity.value = withTiming(
        0,
        { duration: 150, easing: Easing.out(Easing.quad) },
        finished => {
          "worklet";
          if (finished) {
            // Phase 2: Switch content ONLY when fully invisible (callback runs on UI thread)
            runOnJS(setActiveRoomConversationId)(roomConversationId);
            // Phase 3: Fade in after state update
            runOnJS(performFadeIn)();
          } else {
            // Animation was interrupted - reset flag so user can try again
            runOnJS(resetAnimatingFlag)();
          }
        },
      );
      slideAnim.value = withTiming(-direction * SCREEN_WIDTH * 0.08, {
        duration: 150,
        easing: Easing.out(Easing.quad),
      });
    },
    [activeRoomConversationId, rooms, slideAnim, contentOpacity],
  );

  const messageListAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: slideAnim.value }],
    opacity: contentOpacity.value,
  }));

  // ===========================================
  // SUPPORTING HOOKS
  // ===========================================

  // A bubble's sender name and avatar are the row the enriched read bundled with
  // its message (`message.sender`): one source, re-read with the list on
  // `users_changed`. Only the tier badge is resolved here.
  const senderTiers = useSenderTiers(visibleMessages);

  const {
    sendMessageWithAttachment,
    sendMultipleAttachments,
    cancelUpload,
    isUploading: isUploadingAttachment,
    uploadProgress: attachmentUploadProgress,
  } = useSendWithAttachments({
    sendMessage,
    addLocalOptimisticMessage,
    updateOptimisticMessage,
    removeOptimisticMessage,
    conversationId: effectiveConversationId,
    userId: userId || "",
    conversationType,
  });

  // Resolve the DIRECT "other user" off the WARM conversation source
  // (displayConversation = groupConversation from useConversation, which is
  // warm-cached) + warm participants — NOT useChatFlow's separately-async
  // `conversation` (it resets to null on every open and awaits
  // getConversationById). Without this the header title/avatar for a DM lagged
  // behind the instant message list, flashing "E2EE Encrypted" + a blank avatar.
  const { otherUser } = useConversationParticipant(
    displayConversation || conversation,
    participants,
    userId,
  );
  const { isBlockedByOther, isBlockedByMe } = useBlockStatus(otherUser?.user_id);
  // This device was removed from its account: it can no longer send anywhere,
  // so the composer says so in place rather than failing one bubble at a time.
  const thisDeviceStopped = useThisDeviceStop();
  // A private group this account is leaving is read-only until the leave's receipt.
  const groupLeaving = useGroupLeaving(isGroupChat ? effectiveConversationId : undefined);
  // Whether the key-change notice is showing. Read here rather than inside
  // the banner because the pinned-message banner floats in the same space and
  // has to know to move down.
  const safetyBannerPeerId = isGroupChat ? null : otherUser?.user_id;
  // The header's voice and video call: the same starter every call entry point
  // uses (startOneToOneCall: the call, its screen, a refusal said). One start at a time from this
  // screen, as the profile's; none in a group, nor while a block stands either way.
  const callStartingRef = useRef(false);
  const callPeerId =
    !isGroupChat && !isBlockedByOther && !isBlockedByMe ? (otherUser?.user_id ?? null) : null;
  const startHeaderCall = useCallback(
    async (kind: "AUDIO" | "VIDEO") => {
      if (!callPeerId || callStartingRef.current) return;
      callStartingRef.current = true;
      try {
        await startOneToOneCall({ peerId: callPeerId, conversationId: id ?? null, kind }, router);
      } finally {
        callStartingRef.current = false;
      }
    },
    [callPeerId, id, router],
  );
  const safetyBannerVisible = useSafetyNumberBannerVisible(safetyBannerPeerId);

  // Screenshot protection: read group-level flag (from groupConversation) or
  // the DM participants' user-level flags, then activate native blocking
  // (FLAG_SECURE / SecureField wrapper) for the duration of this screen.
  const screenshotGuard = useChatScreenshotGuard(
    groupConversation,
    participants,
    userId ?? undefined,
  );
  useEffect(() => {
    if (!screenshotGuard.active || !effectiveConversationId) return;
    const ownerId = `chat:${effectiveConversationId}`;
    acquireScreenCaptureBlock(ownerId);
    return () => {
      releaseScreenCaptureBlock(ownerId);
    };
  }, [screenshotGuard.active, effectiveConversationId]);

  // OPTIMIZATION: Use shared context instead of creating new hook instance
  const { acceptDirectRequest, blockDirectRequest } = useMessageRequestsContext();

  // Check if this is a pending message request (DIRECT conversation with PENDING_ACCEPTANCE status)
  // For recipient: shows Accept/Block buttons
  const isPendingRequest = useMemo(() => {
    if (!conversation || !userId) return false;
    const isDirectChat = conversation.conversation_type === "DIRECT";
    const isRecipient = conversation.created_by !== userId;
    return isDirectChat && conversation.status === "PENDING_ACCEPTANCE" && isRecipient;
  }, [conversation, userId]);

  // Check if current user is the sender waiting for response
  // For sender: shows "waiting for response" message
  const isPendingAsSender = useMemo(() => {
    if (!conversation || !userId) return false;
    const isDirectChat = conversation.conversation_type === "DIRECT";
    const isSender = conversation.created_by === userId;
    return isDirectChat && conversation.status === "PENDING_ACCEPTANCE" && isSender;
  }, [conversation, userId]);

  // Get the newest message ID for smarter auto-scroll
  const newestMessageId = visibleMessages.length > 0 ? visibleMessages[0].message_id : undefined;

  // Unread mentions for notification
  const {
    unreadMentions,
    unreadCount: unreadMentionCount,
    markAsSeen: markMentionsAsSeen,
  } = useUnreadMentions({
    conversationId: effectiveConversationId,
    userId: userId || "",
  });

  // Ref to track jumping state for useChatScroll (avoids circular dependency)
  const isJumpingRef = useRef(false);

  // Measured from the list itself; see the comment on jumpLandingRef below.
  // Refs, and passed as a ref, so this does not depend on being declared before
  // the values it is computed from.
  const listHeightRef = useRef(0);
  /**
   * How to land a jump, asked fresh each time with the anchor the jump carries.
   *
   * A function rather than a number because the answer depends on WHICH part of
   * the message was jumped to — see jumpLanding. Kept in a ref so the scroll
   * hook's identity stays stable across the renders that recompute the band.
   */
  const jumpLandingRef = useRef<
    (anchor: JumpAnchor) => { viewPosition: number; viewOffset: number }
  >(() => ({ viewPosition: 0.5, viewOffset: 0 }));
  // The jump hook's answer to a scroll that cannot reach a message the list has
  // never laid out; filled in below, once that hook exists.
  const unreachableRef = useRef<((messageId: string) => void) | null>(null);
  const {
    flatListRef,
    scrollToBottom: scrollListToBottom,
    scrollToMessage,
    handleScrollToIndexFailed,
    holdFollow,
    releaseFollowHold,
  } = useChatScroll(
    visibleMessages.length,
    isJumpingRef.current,
    newestMessageId,
    showScrollToBottom,
    jumpLandingRef,
    unreachableRef,
  );
  // To the newest message. After a jump the window ends in the past: it is
  // replaced with the live one first, and the remounted list opens
  // there, at the newest message.
  const scrollToBottom = useCallback(() => {
    if (isLive) scrollListToBottom();
    else void returnToLatest();
  }, [isLive, scrollListToBottom, returnToLatest]);

  // Message jump (reactions, mentions, deep links)
  const {
    jumpIndicator,
    reactionHighlightId,
    isJumpingToMessage,
    handleUnreadReactionPress: onUnreadReactionPress,
    handleUnreadMentionPress: onUnreadMentionPress,
    scrollToOriginalMessage,
    jumpToTargetMessage,
    handleUnreachable,
    findMessageIndex,
  } = useChatMessageJump({
    messagesWithSeparators,
    showAroundMessage,
    onJumpUnavailable: outcome => {
      // A tap that cannot land has to say so — it used to be a console.log and
      // nothing on screen, so the pinned bar looked broken. And say
      // WHICH: a message that is gone is not one that could not be fetched.
      if (outcome === "missing") {
        showAlert("Message unavailable", "That message is no longer available.");
      } else {
        showAlert("Couldn't load that message", "Check your connection and try again.");
      }
    },
    scrollToMessage,
    holdFollow,
    markReactionsAsSeen,
    markMentionsAsSeen,
  });
  useEffect(() => {
    unreachableRef.current = handleUnreachable;
  }, [handleUnreachable]);

  // Loads at the window's edges wait while a jump replaces the window and
  // scrolls to its target: the remounted list starts at its newest row, which is
  // within reach of the newer edge, and a page loaded there before the one
  // scroll would be a page the reader did not scroll to.
  const handleEndReached = useCallback(() => {
    if (isJumpingRef.current) return;
    void loadMoreMessages();
  }, [loadMoreMessages]);
  const handleStartReached = useCallback(() => {
    if (isJumpingRef.current || isLive) return;
    void loadNewer();
  }, [loadNewer, isLive]);

  // Keep ref in sync with hook state
  useEffect(() => {
    isJumpingRef.current = isJumpingToMessage;
  }, [isJumpingToMessage]);

  // Wrapped handlers for notification press
  const handleUnreadReactionPress = useCallback(() => {
    onUnreadReactionPress(unreadReactions);
  }, [onUnreadReactionPress, unreadReactions]);

  const handleUnreadMentionPress = useCallback(() => {
    onUnreadMentionPress(unreadMentions);
  }, [onUnreadMentionPress, unreadMentions]);

  // Long-press the reaction/mention pill = "mark all read" — clears the
  // whole badge without jumping to the oldest item. Confirmed via an alert first
  // (destructive-ish: it silences every pending reaction/mention at once). No
  // timestamp arg advances the seen-cursor to now, so every currently-unread
  // reaction/mention is marked seen (and syncs cross-device via the same outbox
  // path as a tap).
  const handleReadAllReactions = useCallback(() => {
    // Haptic the instant the long-press is recognized (before the confirm) so the
    // gesture feels registered — matches the Medium impact used for long-press
    // elsewhere (LongPressChatRow / RoomManagement).
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    showAlert("Mark all reactions as read?", "This clears every unread reaction in this chat.", [
      { text: "Cancel", style: "cancel" },
      { text: "Mark all read", onPress: () => void markReactionsAsSeen() },
    ]);
  }, [markReactionsAsSeen]);

  const handleReadAllMentions = useCallback(() => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    showAlert("Mark all mentions as read?", "This clears every unread mention in this chat.", [
      { text: "Cancel", style: "cancel" },
      { text: "Mark all read", onPress: () => void markMentionsAsSeen() },
    ]);
  }, [markMentionsAsSeen]);

  // Auto-mark reactions/mentions seen when their message scrolls into the
  // viewport (≥50%, short dwell), coalesced. Paused while a pill/deep-link jump
  // is animating so the programmatic scroll-through doesn't mark everything it
  // flies past. Contiguous-prefix semantics (see hook) keep it consistent with
  // the mark-to-oldest pill and never over-clear an unseen item.
  // Which pin the banner is naming, held as the MESSAGE ID.
  //
  // Held here rather than in the banner because it comes from two places the
  // banner cannot see: the reader's scroll position, and a tap moving to the
  // next pin. `null` means "nobody has told us yet" — before the first scroll
  // report the banner falls back to the newest pin, which is what it always
  // showed and where an inverted list opens.
  //
  // An ID and not an index. Pins are ordered by the position of the pinned
  // MESSAGE, so pinning an OLD message inserts one in the middle and shifts
  // every number after it. A stored index would then silently point at a
  // different pin — the banner would start naming its neighbour without the
  // reader moving, and stay wrong until the next scroll. An id survives the
  // renumbering: the same message keeps being named, and only its number
  // changes, which is the honest thing to show.
  const [pinnedBannerMessageId, setPinnedBannerMessageId] = useState<string | null>(null);
  // State, not a ref: the list's top padding renders from it.
  const [pinnedBannerHeight, setPinnedBannerHeight] = useState(0);
  /**
   * Whether the banner is still following the scroll.
   *
   * Tapping the banner is an explicit choice of pin, and the jump it triggers
   * scrolls the list — which produces a viewability report like any other. With
   * two pins inside one screenful that report re-picks the earlier one and the
   * banner snaps back to the pin the reader just left: it visibly advances and
   * then returns.
   *
   * A programmatic scroll must not overrule the person who caused it. The tap
   * takes ownership, and the reader's next drag hands it back — the same
   * "did the user actually scroll" distinction unreadUserScrolledRef draws a
   * few lines down, for the same reason.
   */
  const pinnedBannerFollowsScrollRef = useRef(true);
  // Read inside a stable callback, so it never re-creates onViewableItemsChanged.
  const pinnedMessagesRef = useRef(pinnedMessages);
  pinnedMessagesRef.current = pinnedMessages;

  // Position from identity. Falls back to the newest pin when nothing has been
  // chosen yet, or when the chosen one has been unpinned out from under us.
  const pinnedBannerActiveIndex = useMemo(() => {
    const fallback = Math.max(pinnedMessages.length - 1, 0);
    if (!pinnedBannerMessageId) return fallback;
    const found = pinnedMessages.findIndex(p => p.messageId === pinnedBannerMessageId);
    return found === -1 ? fallback : found;
  }, [pinnedMessages, pinnedBannerMessageId]);

  const { onViewableItemsChanged, viewabilityConfig } = useViewportSeenTracking({
    conversationId: effectiveConversationId,
    unreadReactions,
    unreadMentions,
    markReactionsAsSeen,
    markMentionsAsSeen,
    enabled: !isJumpingToMessage,
  });

  /**
   * Two consumers of one list's viewability, each with the config it needs.
   *
   * `viewabilityConfigCallbackPairs` is the supported way to do this; the
   * often-repeated "a list gets only one onViewableItemsChanged" is true of
   * that PROP and not of the list (FlatList.js takes the pairs when they are
   * present and the single prop otherwise). Folding the banner into the
   * seen-tracking callback instead — the first attempt here — made it inherit a
   * config built to be conservative: half the row visible, a 350ms dwell, and
   * nothing at all before the first touch (and load-bearing there).
   * Reports that sparse are right for "has this been read" and useless for a
   * position indicator: the number skipped pins and moved after the scroll had
   * already stopped.
   *
   * So the banner gets its own: any sliver counts, no dwell, and it reports
   * from mount. It writes no state of its own and only reads the pins, so the
   * extra callbacks cost nothing.
   *
   * Built ONCE in a ref because the list reads this array at construction and
   * ignores later identities. Both callbacks and both configs are themselves
   * stable, so nothing here goes stale.
   */
  /**
   * How much of the screen the floating chrome covers at the TOP of the chat —
   * header, room slider, and the pinned banner when it is up. The list is
   * inverted, so this is its contentContainer's paddingBottom.
   *
   * The banner's part is MEASURED. It was a hardcoded 52 written against an
   * older version of that component, with nothing keeping the two in step — the
   * same kind of stale constant that made this ticket take three attempts.
   */
  const topChromeHeight =
    insets.top +
    (isGroupChat && rooms.length > 0
      ? Platform.OS === "android"
        ? 126
        : 140
      : Platform.OS === "android"
        ? 76
        : 90) +
    // The pinned banner floats below the header/slider; clear it so the
    // top-of-list items (Loading older messages… / Start of conversation) are
    // not hidden behind it.
    (pinnedMessages.length > 0
      ? (pinnedBannerHeight || PINNED_BANNER_FALLBACK_HEIGHT) + PINNED_BANNER_GAP
      : 0);

  // The band a reader can actually read, recomputed each render — see
  // jumpViewPosition. Its bottom is the top of the floating stack, not the top
  // of the composer: the scroll-down button and the unread pills sit in
  // between, and a message centred against the composer landed behind them.
  //
  // Positioned by the SAME expression that places the buttons themselves, so a
  // pill appearing or the keyboard opening moves the landing with it rather
  // than leaving this to drift.
  const floatingStackBottom =
    FLOATING_BUTTON_BASE_BOTTOM +
    (!isKeyboardOpen && unreadMentionCount > 0 ? FLOATING_BUTTON_STACK_OFFSET : 0) +
    (!isKeyboardOpen && unreadCount > 0 ? FLOATING_BUTTON_STACK_OFFSET : 0);
  jumpLandingRef.current = anchor =>
    jumpLanding(
      listHeightRef.current,
      topChromeHeight,
      listHeightRef.current - floatingStackBottom - FLOATING_BUTTON_SIZE - FLOATING_BUTTON_GAP,
      anchor,
    );

  const pinnedBannerViewability = useRef({
    itemVisiblePercentThreshold: 0,
    minimumViewTime: 0,
    waitForInteraction: false,
  }).current;

  const onPinnedBannerViewableItems = useRef(
    ({ viewableItems }: { viewableItems: ViewToken[] }) => {
      if (!pinnedBannerFollowsScrollRef.current) return;
      const pins = pinnedMessagesRef.current;
      if (pins.length === 0) return;
      // The bottom edge of the viewport — the newest message on screen. See
      // pinnedBannerPosition for why this is the only measurement taken.
      let newest: string | null = null;
      for (const token of viewableItems) {
        if (!token.isViewable) continue;
        const item = token.item as { type?: string; data?: unknown } | undefined;
        if (!item || item.type !== "message") continue;
        const sentAt = (item.data as { sent_at?: string } | null)?.sent_at;
        if (!sentAt) continue;
        if (newest === null || sentAt > newest) newest = sentAt;
      }
      const match = pinIndexForPosition(pins, newest);
      if (match === null) return;
      const messageId = pins[match].messageId;
      setPinnedBannerMessageId(prev => (prev === messageId ? prev : messageId));
    },
  ).current;

  const viewabilityConfigCallbackPairs = useRef([
    { viewabilityConfig, onViewableItemsChanged },
    {
      viewabilityConfig: pinnedBannerViewability,
      onViewableItemsChanged: onPinnedBannerViewableItems,
    },
  ]).current;

  // In-chat lag (authoritative throttle signal): while THIS chat is open, the
  // app-root chats-list aggregation (useSummaries) is off-screen — tell it to
  // throttle hard so it stops hogging the shared read connection on every
  // presence/reaction/receipt event and janking this chat (incl. room switches).
  // Driven by the chat screen itself because a tab screen's own focus/blur is
  // unreliable across navigators; on leave we re-activate the list.
  const focusInfra = useInfra();
  useFocusEffect(
    useCallback(() => {
      if (!focusInfra) return;
      focusInfra.emitter.emit("chatslist_blur");
      return () => focusInfra.emitter.emit("chatslist_focus");
    }, [focusInfra]),
  );

  // Note: scroll tracking logic now handled by useChatScrollTracking hook

  // Auto-navigate away when the conversation isn't available (deleted, or the
  // id doesn't resolve to any row — `useConversation` filters `deleted_at IS
  // NULL` so the hook returns null for both cases). Fires both on entry and on
  // live deletion: without this, a user who lands on a deleted DM (e.g. they
  // re-tap an old chat preview, or open a stale notification) sees a stuck
  // "not-found" view AND the input still accepts text. Sends from that screen
  // hit the server with "not a participant" because the participant row was
  // marked left_at during delete.
  // Navigate-away on a genuinely-missing conversation is handled by ONE
  // delayed effect keyed on `contentState.type === "not-found"` (below), which
  // is itself derived from `conversationUnavailable`. The 300ms delay avoids a
  // flash on a transient empty frame; all exit paths route through
  // `handleNavigateAway` (canGoBack? back : replace) so a miss never stacks a
  // duplicate tabs screen.

  // WebSocket subscriptions for conversation events (block/delete)
  // Fire the exit exactly once. The removed/deleted apply handlers emit
  // participants_changed + conversation_meta_changed possibly several times as
  // events land, and useChatSubscriptions re-checks on each — without this latch
  // every emit called router.back() again, popping multiple screens and flashing
  // the chat in and out. One removal = one navigation.
  const hasNavigatedAwayRef = useRef(false);
  const handleNavigateAway = useCallback(
    (reason: string) => {
      if (hasNavigatedAwayRef.current) return;
      hasNavigatedAwayRef.current = true;
      console.log(`[ChatScreen] ${reason}, navigating away`);
      // Always land on the chats list — the app-wide convention for leaving a
      // conversation. Pop to the EXISTING (tabs) root (exitToTabs), not
      // replace("/(tabs)") — the latter mounts a SECOND (tabs) instance when a
      // screen (e.g. the group-info Leave button) is pushed on top of this chat.
      // router.back() was also wrong there: it only popped that pushed screen and
      // stranded the user on the now-dead chat.
      exitToTabs(router);
    },
    [router],
  );

  useChatSubscriptions({
    conversationId: id,
    userId: userId ?? undefined,
    otherUserId: otherUser?.user_id,
    // Drives the message catch-up on the open room's OWN topic (rooms are child
    // CHANNEL conversations); null while viewing General. Without this a member
    // who joined after a room's messages were posted sees "no messages".
    activeRoomConversationId,
    onNavigateAway: handleNavigateAway,
  });

  // Track if we've already handled the target message
  const hasHandledTargetMessage = useRef(false);

  // Reset the once-flag whenever the targetMessageId changes (e.g. user
  // is already in conversation X, gets a fresh push for msg B in the same
  // conversation, taps it → router.push lands on the same screen with new
  // params; without this reset the ref would still be true from msg A and
  // we'd never jump to B).
  useEffect(() => {
    hasHandledTargetMessage.current = false;
  }, [targetMessageId]);

  // Handle deep-link to a specific message (push notification tap, mention
  // deep link). Routes through useChatMessageJump.jumpToTargetMessage so
  // the highlight state lives in the same source of truth as the in-app
  // jump handlers — no parallel highlight system.
  //
  // jumpToTargetMessage handles BOTH cases:
  //  - target in loaded window → immediate scroll + highlight
  //  - target outside window (old push) → enters pendingJumpMessageId
  //    state and auto-loads older pages until found OR history exhausted.
  //
  // We fire-and-forget here (no boolean return) — the hook owns retry +
  // give-up semantics. ChatScreen just kicks off the jump once per
  // targetMessageId arrival. The app-lock cover sits over the whole app, so the
  // jump runs beneath it (the old gate read a flag nothing wrote).
  useEffect(() => {
    const handleTargetMessage = () => {
      // Not gated on the list having rows: a jump replaces the window, and the
      // chat it opens may hold nothing yet at the live edge. Only on
      // the first read having run, so the window it replaces exists.
      if (!targetMessageId || isLoading) return;
      if (hasHandledTargetMessage.current) return;

      // WAIT for the screen to be on the conversation this navigation targets.
      //
      // A room push updates two params at once. The room effect above and this
      // one run in the SAME commit, and a setState is not visible until the
      // re-render — so this effect would latch (hasHandledTargetMessage) and
      // capture a jumpToTargetMessage still bound to the GROUP, then fire it
      // 600ms later against a conversation the message is not in:
      //
      //   messages.history.around_failed {conversationId: <group>,
      //     messageId: <a message that lives in the room>,
      //     error: "message not found in this conversation"}
      //
      // and the user is told the message is unavailable while looking straight
      // at it in the room strip. The re-render that selects the room re-runs
      // this effect, but the latch has already been taken.
      //
      // Comparing the applied room against the param is exactly "has the
      // navigation landed yet"; when it has, this runs against the right
      // conversation. Both directions, since absence is a value here too.
      if ((initialRoomConversationId || null) !== activeRoomConversationId) return;

      // CLAIM THE JUMP IN THE SAME SYNCHRONOUS RUN AS THE CHECK ABOVE — no
      // suspension point between them.
      //
      // The claim used to sit below an await, so the check and the claim were
      // separated by a suspension point. Every effect run that started while
      // that await was in flight passed the check — none of them had claimed
      // yet — and each went on to schedule its own jump. On device that
      // produced three of these for ONE tap:
      //
      //   [ChatScreen] Jumping to push target message: 5c3503b0-…
      //   [ChatScreen] Jumping to push target message: 5c3503b0-…
      //   [ChatScreen] Jumping to push target message: 5c3503b0-…
      //
      // three scroll sequences racing each other on one list, which is exactly
      // "sometimes it lands, sometimes it doesn't". The effect re-runs several
      // times in that window by design — the room switch empties and refills
      // visibleMessages and rebuilds jumpToTargetMessage — so the claim has to
      // be atomic with respect to those runs, i.e. taken synchronously.
      hasHandledTargetMessage.current = true;

      // Brief settle delay so the FlatList has measured the visible window
      // before scrollToIndex; without it scrollToIndex can throw on iOS.
      setTimeout(() => {
        console.log("[ChatScreen] Jumping to push target message:", targetMessageId);
        // A pin push deep-links to the pinned message. Show the
        // pushpin "pop" (same as a banner jump) when the target is CURRENTLY
        // pinned — reflecting live state, so a since-unpinned target jumps plainly.
        jumpToTargetMessage(targetMessageId, { pin: isMessagePinned(targetMessageId) });
      }, 600);
    };

    handleTargetMessage();
  }, [
    targetMessageId,
    isLoading,
    jumpToTargetMessage,
    isMessagePinned,
    initialRoomConversationId,
    activeRoomConversationId,
  ]);

  // OPEN ON THE FIRST UNREAD MESSAGE. When the read cursor stands
  // below what the window shows, the first unread message is not in the list:
  // the window is replaced with one starting just under the cursor — fetching
  // what follows the cursor first when this device does not hold it — and the
  // divider and the positioning below take it from there. A push target owns
  // the open instead. Once per open.
  const openedAtUnreadRef = useRef<string | null>(null);
  useEffect(() => {
    if (targetMessageId || !boundaryResolved || boundary?.kind !== "after") return;
    if (windowFloorSeq === null || windowFloorSeq <= boundary.seq + 1) return;
    const key = `${effectiveConversationId}:${boundary.seq}`;
    if (openedAtUnreadRef.current === key) return;
    openedAtUnreadRef.current = key;
    void showFromSeq(boundary.seq).then(outcome =>
      logger.info("chat.open_at_unread", {
        conversationId: effectiveConversationId,
        cursorSeq: boundary.seq,
        outcome,
      }),
    );
  }, [
    targetMessageId,
    boundaryResolved,
    boundary,
    windowFloorSeq,
    effectiveConversationId,
    showFromSeq,
  ]);

  // Position at the "New messages" divider ONCE per open — WITHOUT animation, so
  // the chat lands at the divider with a single non-animated reposition rather
  // than the slide "jump" UX reserved for reactions/mentions/deep-links. A
  // deep-link target (push tap) owns the initial scroll, so we defer to it when
  // present. The frozen anchor (always in the loaded window) guarantees a stable
  // target, so we use scrollToMessage directly — no load-older-pages loop needed.
  useEffect(() => {
    if (hasScrolledToUnreadRef.current) return;
    if (targetMessageId) return; // deep-link jump owns the initial scroll
    if (!unreadAnchorId) return; // capture pending / nothing unread
    if (visibleMessages.length === 0) return;
    hasScrolledToUnreadRef.current = true;
    unreadScrollPendingRef.current = true; // keep the failure-retry non-animated
    // Settle delay so the FlatList has measured the window before scrollToIndex.
    setTimeout(() => {
      scrollToMessage(unreadAnchorId, messagesWithSeparators, false);
      // Release the non-animated retry flag once the positioning has settled.
      setTimeout(() => {
        unreadScrollPendingRef.current = false;
      }, 1200);
    }, 400);
  }, [
    unreadAnchorId,
    targetMessageId,
    visibleMessages.length,
    messagesWithSeparators,
    scrollToMessage,
  ]);

  const {
    selectedMessage,
    contextMenuVisible,
    selectedImageUri,
    canEdit,
    handleMessageLongPress,
    handleCopyMessage,
    handleDeleteMessage,
    handleAddReaction,
    handleStartEdit,
    handleSeenBy,
    closeContextMenu,
  } = useMessageContextMenu(userId, mayPostHere);

  // State for showing receipts modal from context menu
  const [receiptsMessageId, setReceiptsMessageId] = useState<string | null>(null);

  // Handler for showing receipts from context menu
  const handleShowReceipts = useCallback((message: Message) => {
    if (message.message_id) {
      setReceiptsMessageId(message.message_id);
    }
  }, []);

  // Handler for closing receipts modal
  const handleCloseReceipts = useCallback(() => {
    setReceiptsMessageId(null);
  }, []);

  // The composer, asked to let go of its field before the message editor opens.
  const chatInputRef = useRef<ChatInputHandle>(null);
  // The draft's link preview, asked for while the text is composed,
  // for this account and this screen.
  const {
    onDraftTextChange,
    draftLinkPreview,
    draftLinkPreviewLoading,
    dismissDraftLinkPreview,
    withoutLinkPreview,
  } = useComposerLinkPreview(userId);

  // The message editor: the full-screen editor in its edit mode (MessageEditor).
  const [editModalVisible, setEditModalVisible] = useState(false);
  const [editingMessageContent, setEditingMessageContent] = useState("");
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);

  // Reply state
  const [replyingToMessage, setReplyingToMessage] = useState<Message | null>(null);

  // Handle edit message
  const handleEditMessage = useCallback(() => {
    if (selectedMessage?.message_id) {
      const content =
        (selectedMessage as any).decrypted_content || selectedMessage.encrypted_content || "";
      setEditingMessageId(selectedMessage.message_id);
      setEditingMessageContent(content);
      // The composer lets go of its field before the editor's window opens, as
      // it does for its own expand button, so the keyboard Android would hand
      // back to it when the editor closes stays down. Not mounted (the search
      // bar or a request holds its slot): there is no composer to release.
      chatInputRef.current?.releaseForEditor();
      handleStartEdit();
      setEditModalVisible(true);
    }
  }, [selectedMessage, handleStartEdit]);

  const handleSaveEdit = useCallback(
    async (newContent: string) => {
      if (editingMessageId) {
        try {
          await editMessage(editingMessageId, newContent);
          setEditModalVisible(false);
          setEditingMessageId(null);
        } catch (error) {
          console.error("[ChatScreen] Error editing message:", error);
          showAlert("Error", "Failed to edit message. Please try again.");
          setEditModalVisible(false);
          setEditingMessageId(null);
        }
      } else {
        setEditModalVisible(false);
        setEditingMessageId(null);
      }
    },
    [editingMessageId, editMessage],
  );

  // "Send now" on a parked message: the boot revive, on the user's
  // word. Event handler, so it fails loudly and says why.
  const handleSendNow = useCallback(async () => {
    try {
      const infra = getLocalFirstInfra();
      await sendParkedNow({
        outbox: infra.outboxRepo,
        emitter: infra.emitter,
        kick: () => infra.outboxFlusher.kick(),
      });
    } catch (error) {
      console.error("[ChatScreen] Error sending parked messages now:", error);
      showAlert("Couldn't send now", formatUserError(humanizeSendMessageError(error)));
    }
  }, []);

  // "Send again" on a refused text: its words as a new message.
  const handleSendAgain = useCallback(
    async (message: Message) => {
      try {
        await sendAgain(message as DecryptedMessage);
      } catch (error) {
        console.error("[ChatScreen] Error sending a refused message again:", error);
        showAlert("Couldn't send message", formatUserError(humanizeSendMessageError(error)));
      }
    },
    [sendAgain],
  );

  const handleCancelEdit = useCallback(() => {
    setEditModalVisible(false);
    setEditingMessageId(null);
  }, []);

  // Replying does NOT move the list, and that is the whole handler.
  //
  // It used to jump to index 0 — the newest message, the list being inverted —
  // with a 140px offset "to make room for reply bar". That was true when it was
  // written: the composer was absolutely positioned, so the list could not see
  // it and room had to be opened by hand. The composer is now a real
  // in-flow sibling, so the reply bar now takes its own space, the list is
  // `flex: 1` against it, and `maintainVisibleContentPosition` holds the content
  // still while it resizes. The scroll outlived its reason and only threw the
  // user away from the message they were answering.
  //
  // Nothing downstream wants it either: the send handlers call scrollToBottom()
  // themselves once a message actually goes out, which is where jumping to the
  // newest message belongs.
  const handleReplyToMessage = useCallback(() => {
    if (selectedMessage) {
      setReplyingToMessage(selectedMessage);
      closeContextMenu();
    }
  }, [selectedMessage, closeContextMenu]);

  // Cancel reply
  const handleCancelReply = useCallback(() => {
    setReplyingToMessage(null);
  }, []);

  // Get sender name for reply preview
  const getReplyingSenderName = useCallback(
    (message: Message) => {
      if (message.sender_id === userId) {
        return "You";
      }
      const sender = participants.find(p => p.user_id === message.sender_id);
      return peerDisplayName(sender, isGroupChat);
    },
    [userId, participants, isGroupChat],
  );

  // Animated delete: First triggers animation, then deletes after animation completes
  const handleAnimatedDelete = useCallback(async (messageId: string) => {
    // Mark message as deleting to trigger animation
    setDeletingMessageIds(prev => new Set(prev).add(messageId));
    // Note: Actual deletion happens in onDeleteAnimationComplete callback
  }, []);

  // Called when delete animation completes
  // The row stays "deleting" — collapsed, taking no height — until the delete has
  // taken it out of the list, so no gap stands where it was while the delete is
  // written. A delete that fails gives the row back as it was.
  // A delete already sent for an id is not sent again: a row the list mounts again
  // while its delete is being written plays its animation again and ends it again.
  const deletesInFlightRef = useRef(new Set<string>());
  const handleDeleteAnimationComplete = useCallback(
    (messageId: string) => {
      if (deletesInFlightRef.current.has(messageId)) return;
      deletesInFlightRef.current.add(messageId);
      deleteMessage(messageId)
        .catch(error => {
          console.error("[ChatScreen] Error deleting message after animation:", error);
        })
        .finally(() => {
          deletesInFlightRef.current.delete(messageId);
          setDeletingMessageIds(prev => {
            const next = new Set(prev);
            next.delete(messageId);
            return next;
          });
        });
    },
    [deleteMessage],
  );

  // Stable handler for tapping avatars inside MessageBubble. Lifted to
  // component level (not inlined per-row in renderItem) so MessageBubble's
  // React.memo guard sees a stable function ref across renders. Without
  // this the bubble re-renders on every parent state change — verified via
  // the UserAvatar log-spam pattern in the v11 calling-test sessions.
  const handleAvatarPress = useCallback(
    (selectedUserId: string) => {
      if (selectedUserId && selectedUserId !== currentUser?.user_id) {
        router.push(`/profile/${selectedUserId}?fromConversation=${id}`);
      }
    },
    [currentUser?.user_id, router, id],
  );

  // Stable FlatList renderItem. Extracted from inline JSX so the FlatList
  // can shortcut its diff path and so the per-row inline closures that used
  // to wrap onReactionPress / onDeleteAnimationComplete are replaced with
  // top-level stable refs. With this + React.memo on MessageBubble, only
  // the bubble whose backing data actually changed re-renders on any given
  // ChatScreen state update — instead of every bubble re-rendering every
  // time anything in the screen changes (the v11 audit hot path).
  const isGroupChatRender = displayConversation?.conversation_type === "GROUP";
  const renderListItem = useCallback(
    ({ item, index }: { item: MessageWithDateSeparator; index: number }) => {
      if (item.type === "date_separator") {
        return <DateSeparator date={item.data as Date} />;
      }

      if (item.type === "unread_separator") {
        return <UnreadSeparator />;
      }

      const message = item.data as Message;

      const prevItem = messagesWithSeparators[index - 1];
      const prevMessage = prevItem?.type === "message" ? (prevItem.data as Message) : null;

      // inverted list: index + 1 is the message above (older)
      const nextItem = messagesWithSeparators[index + 1];
      const nextMessage = nextItem?.type === "message" ? (nextItem.data as Message) : null;

      const isNextFromDifferentUser = prevMessage
        ? message.sender_id !== prevMessage.sender_id
        : false;

      const isFirstInSequence = !nextMessage || nextMessage.sender_id !== message.sender_id;
      const canDelete = canUserDeleteMessage(message);

      return (
        <MessageBubble
          message={message}
          isFromUser={message.sender_id === userId}
          currentUserId={userId ?? undefined}
          senderUser={(message as DecryptedMessage).sender ?? null}
          senderTier={message.sender_id ? senderTiers.get(message.sender_id) : undefined}
          onLongPress={handleMessageLongPress}
          onReactionPress={handleReaction}
          onReplyPress={scrollToOriginalMessage}
          onAvatarPress={handleAvatarPress}
          onDeleteAttachment={deleteMessage}
          isNextFromDifferentUser={isNextFromDifferentUser}
          isGroupChat={isGroupChatRender}
          isFirstInSequence={isFirstInSequence}
          participants={participants}
          jumpIndicatorKind={
            jumpIndicator && jumpIndicator.id === message.message_id ? jumpIndicator.kind : null
          }
          reactionHighlight={reactionHighlightId === message.message_id}
          isDeleting={message.message_id ? deletingMessageIds.has(message.message_id) : false}
          onDeleteAnimationComplete={handleDeleteAnimationComplete}
          showReceiptsFromContextMenu={message.message_id === receiptsMessageId}
          onCloseReceiptsFromContextMenu={handleCloseReceipts}
          isSelectionMode={isSelectionMode}
          isSelected={message.message_id ? isMessageSelected(message.message_id) : false}
          onToggleSelection={toggleMessageSelection}
          canDelete={canDelete}
          replyQuote={
            message.reply_to_message_id
              ? (replyQuotes.get(message.reply_to_message_id) ?? null)
              : null
          }
          onLinkPress={handleLinkPress}
          onLinkLongPress={handleLinkLongPress}
          onSendNow={handleSendNow}
          onSendAgain={handleSendAgain}
        />
      );
    },
    [
      messagesWithSeparators,
      userId,
      senderTiers,
      participants,
      isGroupChatRender,
      jumpIndicator,
      reactionHighlightId,
      deletingMessageIds,
      receiptsMessageId,
      isSelectionMode,
      isMessageSelected,
      replyQuotes,
      canUserDeleteMessage,
      handleMessageLongPress,
      handleReaction,
      scrollToOriginalMessage,
      handleAvatarPress,
      deleteMessage,
      handleDeleteAnimationComplete,
      handleCloseReceipts,
      toggleMessageSelection,
      handleLinkPress,
      handleLinkLongPress,
      handleSendNow,
      handleSendAgain,
    ],
  );

  // State for bulk delete in progress
  const [isBulkDeleting, setIsBulkDeleting] = useState(false);

  // Handle bulk delete from selection mode
  const handleBulkDelete = useCallback(async () => {
    if (selectedCount === 0) return;

    // Filter to only messages the user can delete (based on permissions)
    const deletableIds = Array.from(selectedMessageIds).filter(msgId => {
      const msg = messages.find(m => m.message_id === msgId);
      return msg && canUserDeleteMessage(msg);
    });

    if (deletableIds.length === 0) {
      showAlert("Cannot Delete", "You don't have permission to delete these messages.");
      return;
    }

    const confirmMessage =
      deletableIds.length < selectedCount
        ? `Delete ${deletableIds.length} of ${selectedCount} selected messages? (Some messages can't be deleted)`
        : `Delete ${deletableIds.length} message${deletableIds.length > 1 ? "s" : ""}?`;

    showAlert("Delete Messages", confirmMessage, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete",
        style: "destructive",
        onPress: async () => {
          setIsBulkDeleting(true);
          try {
            await deleteMultipleMessages(deletableIds);
            exitSelectionMode();
          } catch (error) {
            console.error("[ChatScreen] Error bulk deleting messages:", error);
            showAlert("Error", "Failed to delete some messages. Please try again.");
          } finally {
            setIsBulkDeleting(false);
          }
        },
      },
    ]);
  }, [
    selectedCount,
    selectedMessageIds,
    messages,
    canUserDeleteMessage,
    deleteMultipleMessages,
    exitSelectionMode,
  ]);

  // Get all deletable message IDs for "Select All" functionality
  const deletableMessageIds = useMemo(() => {
    return messages
      .filter(msg => msg.message_id && canUserDeleteMessage(msg))
      .map(msg => msg.message_id as string);
  }, [messages, canUserDeleteMessage]);

  // Handle select all deletable messages
  const handleSelectAll = useCallback(() => {
    selectAll(deletableMessageIds);
  }, [selectAll, deletableMessageIds]);

  // An accepted friendship that cannot reach the friend yet: said in the
  // header; the composer stays open and the messages show as waiting.
  const peerDeviceWaiting = usePeerDeviceWait(isGroupChat ? undefined : otherUser?.user_id);

  const {
    headerTitle,
    headerSubtitle,
    headerAvatarUrl,
    headerAvatarEncryptionKey,
    headerIsUserAvatar,
    headerStatusColor,
    headerStatusShowDot,
  } = useChatHeader(
    displayConversation || conversation,
    otherUser,
    // Staleness-checked (Presence Layer 2): a peer whose device was killed
    // stops heartbeating, so `otherUserStatus` stays "ONLINE" forever. Gate it
    // on last_seen freshness so the header flips offline once pings stop.
    // Nothing known (a peer this device stopped hearing) stays
    // nothing: "offline" would be a fact this device does not have.
    headerPresenceStatus(false, otherUserStatus, otherUserLastSeen, presenceNowMs),
    effectiveLastSeen ?? null,
    theme,
    memberCounts.total,
    peerDeviceWaiting,
  );

  // Compute effective header title based on selected room
  // When a room is selected, show "GroupName / RoomName", otherwise just show the base header title
  const effectiveHeaderTitle = useMemo(() => {
    if (!isGroupChat || !activeRoomConversationId) {
      // No room selected - show base group/conversation name
      return headerTitle;
    }
    // Room is selected - find the room name
    const selectedRoom = rooms.find(r => r.conversation_id === activeRoomConversationId);
    if (selectedRoom) {
      // Show room name with emoji
      return `${selectedRoom.emoji || "💬"} ${selectedRoom.name}`;
    }
    return headerTitle;
  }, [isGroupChat, activeRoomConversationId, rooms, headerTitle]);

  // Messages with date separators
  // (Moved higher up component)

  // ===========================================
  // EFFECTS
  // ===========================================

  // Track active conversation for notifications.
  //
  // `id` — the conversation this SCREEN is on — NOT `effectiveConversationId`,
  // which is the selected room tab. The two differ only inside a group, and the
  // screen is the right unit: being anywhere in a group (General or any room)
  // means every message in that group is in front of you, so none of them
  // should notify.
  //
  // It is also the only id a push can match. A room push carries the PARENT
  // GROUP as its `conversationId` — the deep-link target, so the tap opens a
  // screen whose header can resolve a name and avatar. So while a room tab was
  // selected the registered id was the room, nothing in that group matched, and
  // EVERY message in it notified while it was on screen. In General
  // the two coincided, which is why the same group behaved correctly there and
  // the defect looked room-specific.
  //
  // A room is never a screen of its own — `useSummaries` renders GROUP|DIRECT in
  // the chats list and never a child CHANNEL, and every route into a room is
  // `/chat/<group>?roomConversationId=<room>` — so `id` is always the group when
  // a room is open. Depending on `id` also stops the set/clear churn that ran on
  // every room swipe.
  useEffect(() => {
    if (id) {
      setActiveConversationId(id);
      PushNotificationService.setActiveConversation(id);

      // Dismiss any pending notifications for this conversation from the device
      // tray. Scoped to the group, so opening it clears its rooms' notifications
      // too — same rule as the suppression above.
      // A refusal is said by name: the chat opens all the same, and its notifications stay
      // until the next open or read takes them down.
      dismissOpenedChatNotifications(id, {
        platform: Platform.OS,
        dismissAndroid: dismissNtfyConversationNotifications,
        dismissIos: chat => PushNotificationService.dismissNotificationsForConversation(chat),
      }).catch(err => {
        logger.warn("notify.open_chat_dismiss_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
    return () => {
      setActiveConversationId(null);
      PushNotificationService.setActiveConversation(null);
    };
  }, [id, setActiveConversationId]);

  // Refresh on focus (conversation data and rooms)
  useFocusEffect(
    useCallback(() => {
      if (id) {
        refreshConversation();
        // Also refresh rooms in case they were created/deleted in group info
        if (isGroupChat) {
          refreshRooms().catch(error => {
            console.error("[ChatScreen] Error refreshing rooms:", error);
          });
        }
      }
    }, [id, refreshConversation, isGroupChat, refreshRooms]),
  );

  // Check for pending room selection (from GroupProfileScreen navigation)
  useFocusEffect(
    useCallback(() => {
      const pendingRoom = consumePendingRoomSelection();
      if (pendingRoom && isGroupChat) {
        // Switch to the pending room
        setActiveRoomConversationId(pendingRoom);
      }
    }, [isGroupChat]),
  );

  // ===========================================
  // IN-CHAT SEARCH (triggered from GroupProfileScreen's Search button)
  // ===========================================
  // Focus is handled declaratively via the SearchBar's `autoFocus={isSearchOpen}`
  // prop — much more reliable than the previous `setTimeout(focus, 80)` race
  // which left the keyboard targeting the message composer instead of the
  // search input.
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");

  useFocusEffect(
    useCallback(() => {
      const pendingSearchFor = consumePendingChatSearchOpen();
      if (pendingSearchFor && pendingSearchFor === id) {
        // Dismiss any keyboard the message composer may already have opened so
        // its focus is fully released before the SearchBar mounts and grabs
        // focus declaratively.
        Keyboard.dismiss();
        setIsSearchOpen(true);
      }
    }, [id]),
  );

  const closeSearch = useCallback(() => {
    setIsSearchOpen(false);
    setSearchQuery("");
    Keyboard.dismiss();
  }, []);

  // Tap-outside-to-dismiss: when the keyboard hides while the search bar is
  // open, also close the search. Hooked to `keyboardWillHide` on iOS (fires
  // at the start of the dismiss animation) so the bar slides down in sync
  // with the keyboard, instead of lingering until the animation finishes.
  // Android only emits `keyboardDidHide`, so we fall back to that there.
  //
  // Only while nothing is typed: with a query the results list is up,
  // and a tap on its empty area hides the keyboard — closing the search then
  // would take the results away under the finger. The X closes it.
  const searchQueryRef = useRef(searchQuery);
  searchQueryRef.current = searchQuery;
  useEffect(() => {
    if (!isSearchOpen) return;
    const event = Platform.OS === "ios" ? "keyboardWillHide" : "keyboardDidHide";
    const sub = Keyboard.addListener(event, () => {
      if (searchQueryRef.current.trim().length > 0) return;
      setIsSearchOpen(false);
      setSearchQuery("");
    });
    return () => sub.remove();
  }, [isSearchOpen]);

  // The search runs over the conversation's whole local history, not the
  // loaded window; its results are drawn over the list, which is left
  // as it is.
  const searchState = useConversationSearch({
    conversationId: effectiveConversationId,
    query: searchQuery,
    active: isSearchOpen,
    viewerUserId: userId ?? null,
    chatHeldRanges: heldRanges,
  });

  // Focus bookkeeping only. The read cursor is captured by useUnreadAnchor,
  // which calls back once it has the boundary — and markAsRead runs from THAT
  // callback, because advancing the cursor before the boundary is read makes
  // the boundary read back as "everything read" and the divider never appears.
  useFocusEffect(
    useCallback(() => {
      onScreenReader.focus();
      return () => {
        onScreenReader.blur();
        // Re-arm the auto-scroll and the drag gate per visit. The anchor itself
        // re-arms inside the hook, on the same blur.
        hasScrolledToUnreadRef.current = false;
        unreadScrollPendingRef.current = false;
        unreadUserScrolledRef.current = false;
      };
    }, [onScreenReader]),
  );

  // Mark new messages as read while screen is focused. Key on `newestMessageId`
  // (visibleMessages[0]) NOT messages.length: the list is windowed to `limit`
  // (50), so when a new message arrives on a full window the count stays 50
  // (oldest drops, newest enters) and a length-keyed effect never re-fires →
  // the recipient's read cursor never advances in real time → double-tick
  // receipts only updated on chat re-entry. Keying on the newest message id
  // re-fires markAsRead the moment a new message lands while focused.
  useEffect(() => {
    // Gated on the boundary read. On a cold open this effect fires the instant
    // the window lands, which can beat the cursor read — and advancing the
    // cursor first makes the boundary read back as "everything read", so the
    // divider never appears at all.
    if (!boundaryResolved) return;
    // Focus and the lock are the reader's to judge: a read withheld
    // under App Lock is sent when the lock comes down with this chat in front.
    if (newestMessageId) {
      onScreenReader.request();
    }
    // onScreenRead is a dependency on purpose: a new function means another
    // conversation (a room switch) is on screen, and it is read like an open.
  }, [newestMessageId, onScreenRead, boundaryResolved, onScreenReader]);

  // ===========================================
  // MESSAGE HANDLERS
  // ===========================================

  // Handle accepting a pending message request
  const handleAcceptRequest = useCallback(async () => {
    if (!effectiveConversationId) return;
    try {
      await acceptDirectRequest(effectiveConversationId);
      // Refresh conversation to update status
      await refreshConversation();
    } catch (error) {
      console.error("[ChatScreen] Error accepting request:", error);
      // Said, as the requests screen says it: an accept that failed in silence left the request
      // on screen with nothing to tell why.
      if (isDoorsNotReady(error)) showAlert("Try again", formatUserError(doorsNotReady));
      else showAlert("Error", "Failed to accept message request");
    }
  }, [effectiveConversationId, acceptDirectRequest, refreshConversation]);

  // Handle blocking a pending message request
  const handleBlockRequest = useCallback(() => {
    const otherUserId = otherUser?.user_id;
    if (!effectiveConversationId || !otherUserId) return;

    showAlert("Block User", "This will block the user and delete the conversation. Are you sure?", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Block",
        style: "destructive",
        onPress: async () => {
          try {
            await blockDirectRequest(effectiveConversationId, otherUserId);
            // Navigate back since conversation is deleted
            router.back();
          } catch (error) {
            console.error("[ChatScreen] Error blocking request:", error);
            showAlert("Error", "Failed to block user");
          }
        },
      },
    ]);
  }, [effectiveConversationId, otherUser?.user_id, blockDirectRequest, router]);

  const handleSendMessage = useCallback(
    async (
      content: string,
      type: "TEXT" | "AUDIO" | "IMAGE" | "VIDEO" | "FILE",
      metadata?: any,
    ): Promise<MessageSendOutcome> => {
      try {
        // Build metadata with replyTo if replying
        const messageMetadata = replyingToMessage?.message_id
          ? { ...metadata, replyTo: replyingToMessage.message_id }
          : metadata;

        if (type === "TEXT") {
          if (!content.trim()) return "not_sent";
          // Read now, before the cleared field's effect ends the draft's dismissal.
          await sendMessage(content, "TEXT", messageMetadata, {
            withoutLinkPreview: withoutLinkPreview(content),
          });
        } else {
          await sendMessageWithAttachment(content, type as AttachmentContentType, messageMetadata);
        }

        // Clear reply state after sending
        setReplyingToMessage(null);
        setTimeout(() => scrollToBottom(), 100);
        return "sent";
      } catch (error) {
        // Storage quota is an EXPECTED, user-facing condition — surface it,
        // don't log it as an error (it's not a bug; logging it spams red).
        if (error instanceof StorageQuotaExceededError) {
          showAlert(
            "Storage limit reached",
            formatUserError(
              humanizeError(error, {
                message: "You've reached your storage limit. Free up space and try again.",
                code: "UPL-003",
              }),
            ),
          );
          return "not_sent";
        }
        // Tell the user, whatever they were sending.
        //
        // This alert used to be gated on `type !== "TEXT"`, so every failed TEXT
        // send went to the console and nowhere else: the user tapped send, no
        // bubble appeared, and nothing said why. A send that fails silently is
        // indistinguishable from one the app simply ignored — and the optimistic
        // bubble is no help here, because a throw before the local write means
        // there is nothing on screen to mark FAILED either.
        //
        // Through humanizeError like every other user-facing failure, so the
        // raw exception never reaches the user and the code is greppable in a
        // report.
        console.error("[ChatScreen] Error sending message:", error);
        showAlert(
          type === "TEXT" ? "Couldn't send message" : "Couldn't send attachment",
          formatUserError(
            type === "TEXT" ? humanizeSendMessageError(error) : humanizeUploadError(error),
          ),
        );
        // Told above; the composer keeps what was not sent (a voice memo).
        return "not_sent";
      }
    },
    [sendMessage, sendMessageWithAttachment, scrollToBottom, replyingToMessage, withoutLinkPreview],
  );

  const handleSendMultipleAttachments = useCallback(
    async (
      attachments: PendingAttachment[],
      caption: string | undefined,
      metadata: any,
      handedOver: () => void,
    ) => {
      try {
        // Merge replyingToMessage into metadata if present
        const messageMetadata = {
          ...metadata,
          ...(replyingToMessage?.message_id ? { replyTo: replyingToMessage.message_id } : {}),
        };
        // The preview and the reply bar leave in the render that paints the
        // message, not after its write: the list moves once.
        await sendMultipleAttachments(attachments, caption, messageMetadata, () => {
          handedOver();
          setReplyingToMessage(null);
        });
        setTimeout(() => scrollToBottom(), 100);
      } catch (error) {
        // Storage quota is an EXPECTED, user-facing condition — surface it,
        // don't log it as an error.
        if (error instanceof StorageQuotaExceededError) {
          showAlert(
            "Storage limit reached",
            formatUserError(
              humanizeError(error, {
                message: "You've reached your storage limit. Free up space and try again.",
                code: "UPL-003",
              }),
            ),
          );
          return;
        }
        console.error("[ChatScreen] Error sending attachments:", error);
        showAlert("Couldn't send attachment", formatUserError(humanizeUploadError(error)));
      }
    },
    [sendMultipleAttachments, scrollToBottom, replyingToMessage],
  );

  // ===========================================
  // INPUT AREA RENDERER (shared between iOS and Android)
  // ===========================================

  const otherUserName = peerDisplayName(otherUser);

  // What this chat protects: the encryption notice opens the sheet for
  // every kind of chat. `id` is always the group when a room is open (rooms are never
  // a screen of their own), and a room keeps its group's kind, so the group's kind is
  // the one to tell.
  const protectionKind = useChatProtectionKind(
    id || undefined,
    displayConversation?.conversation_type,
  );
  const [protectionSheetOpen, setProtectionSheetOpen] = useState(false);
  const openProtectionSheet = useCallback(() => setProtectionSheetOpen(true), []);
  const closeProtectionSheet = useCallback(() => setProtectionSheetOpen(false), []);
  const verifyPeerId = !isGroupChat ? otherUser?.user_id : undefined;
  const openVerify = useCallback(() => {
    if (verifyPeerId) router.push(`/profile/verify/${verifyPeerId}`);
  }, [verifyPeerId, router]);

  const renderInputArea = () => {
    if (isPendingRequest) {
      return (
        <PendingRequestSection
          isPendingRequest={true}
          isPendingAsSender={false}
          otherUserName={otherUserName}
          onAccept={handleAcceptRequest}
          onBlock={handleBlockRequest}
        />
      );
    }

    if (isPendingAsSender) {
      return (
        <PendingRequestSection
          isPendingRequest={false}
          isPendingAsSender={true}
          otherUserName={otherUserName}
          onAccept={handleAcceptRequest}
          onBlock={handleBlockRequest}
        />
      );
    }

    // A member in a read-only room gets the read-only bar in the composer's
    // place; whatever else closes the composer keeps it, naming why, and so
    // does a role not known yet. The composer stays MOUNTED behind the bar, at
    // the same place in the tree, hidden: it holds the draft (text, pending
    // attachments, a recorded memo) for every room of the group, and a member
    // who steps into a read-only room to read finds it again on the way back.
    const readOnlyBar =
      composerSlot({
        mayPostHere,
        roleKnown: currentUserRole !== undefined,
        otherwiseClosed:
          thisDeviceStopped !== null ||
          groupLeaving !== null ||
          suspendedHere ||
          isBlockedByOther ||
          isBlockedByMe,
      }) === "readOnlyBar";

    return (
      <>
        <ChatInput
          ref={chatInputRef}
          hidden={readOnlyBar}
          conversationId={effectiveConversationId}
          onSendMessage={handleSendMessage}
          onSendMultipleAttachments={handleSendMultipleAttachments}
          participants={participants}
          isGroup={isGroupChat}
          disabled={
            thisDeviceStopped !== null ||
            isBlockedByOther ||
            isBlockedByMe ||
            groupLeaving !== null ||
            suspendedHere ||
            !mayPostHere
          }
          disabledMessage={
            // A vanished account says nothing, anywhere (it is being
            // erased behind a blank cover — DeviceRemovedGate).
            thisDeviceStopped?.kind === "vanished"
              ? ""
              : thisDeviceStopped?.kind === "removed"
                ? "This device was removed from your account"
                : thisDeviceStopped?.kind === "displaced"
                  ? "Your account lists this device with a key that isn't this device's"
                  : thisDeviceStopped?.kind === "lapsed"
                    ? "This device was signed out after a long time without use"
                    : groupLeaving
                      ? PRIVATE_GROUP_LEAVING_COPY[groupLeaving.kind]
                      : suspendedHere
                        ? SUSPENDED_COMPOSER_TEXT
                        : !mayPostHere
                          ? "Read only"
                          : isBlockedByOther
                            ? "You have been blocked"
                            : "You blocked this user"
          }
          replyingTo={replyingToMessage}
          replyingSenderName={
            replyingToMessage ? getReplyingSenderName(replyingToMessage) : undefined
          }
          onCancelReply={handleCancelReply}
          isUploadingAttachment={isUploadingAttachment}
          attachmentUploadProgress={attachmentUploadProgress}
          onCancelUpload={cancelUpload}
          onDraftTextChange={onDraftTextChange}
          draftLinkPreview={draftLinkPreview}
          draftLinkPreviewLoading={draftLinkPreviewLoading}
          onDismissDraftLinkPreview={dismissDraftLinkPreview}
        />
        {readOnlyBar ? <ReadOnlyRoomBar /> : null}
      </>
    );
  };

  /** Renders the in-chat search input where the composer normally lives —
   *  same KeyboardAvoidingView slot, so the bar sits flush above the
   *  keyboard. Visual treatment is **identical** to the ChatsScreen search
   *  bar: same GlassContainer wrapper, same inner pill (rgba 0.12 + radius 12),
   *  same icon sizes, same fontSize. Only difference: paddingBottom is 0
   *  because the keyboard already covers the safe-area below. */
  const renderSearchInput = () => (
    <GlassContainer
      style={{
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: "rgba(255,255,255,0.1)",
      }}
      glassStyle={{
        borderRadius: 16,
        marginHorizontal: theme.spacing.sm,
        marginTop: 0,
        marginBottom: 4,
      }}
      isInteractive
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          paddingHorizontal: theme.spacing.md,
          // Symmetric vertical padding so the inner pill is centered in the
          // glass wrapper — top was 2 vs bottom 6 which read as off-balance.
          paddingTop: 6,
          // The keyboard covers the safe area while it is up; with results on
          // screen the search stays open after it hides, and then
          // the bar must clear the home indicator / navigation bar itself.
          paddingBottom: isKeyboardOpen ? 6 : 6 + insets.bottom,
          gap: 10,
        }}
      >
        <View
          style={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            backgroundColor: "rgba(255,255,255,0.12)",
            borderRadius: 12,
            paddingHorizontal: 12,
            paddingVertical: Platform.OS === "android" ? 8 : 10,
            gap: 8,
          }}
        >
          <IconSymbol name="magnifyingglass" size={16} color={theme.colors.textSecondary} />
          <PrivateTextInput
            value={searchQuery}
            onChangeText={setSearchQuery}
            placeholder="Search"
            placeholderTextColor={theme.colors.textSecondary}
            style={{
              flex: 1,
              fontSize: 17,
              color: "#fff",
              padding: 0,
            }}
            autoFocus={isSearchOpen}
            noSuggestions
            autoCapitalize="none"
            returnKeyType="search"
          />
        </View>
        <Pressable
          onPress={closeSearch}
          hitSlop={12}
          style={{ justifyContent: "center", alignItems: "center", padding: 4 }}
        >
          <IconSymbol name="xmark.circle.fill" size={22} color={theme.colors.textSecondary} />
        </Pressable>
      </View>
    </GlassContainer>
  );

  // ===========================================
  // CONTENT STATE DETERMINATION
  // ===========================================

  const contentState: ContentState = useMemo(() => {
    // Transitioning between rooms - show skeleton
    if (isTransitioning && visibleMessages.length === 0) {
      return { type: "transitioning" };
    }

    // Initial loading - show skeleton only on first load ever
    if (isLoading && !hasEverLoadedRef.current && visibleMessages.length === 0) {
      return { type: "initial-loading" };
    }

    // Not found - single readiness predicate (both loaders settled, no row).
    if (conversationUnavailable) {
      return { type: "not-found" };
    }

    // Still loading messages - show skeleton
    if (isLoading && visibleMessages.length === 0) {
      return { type: "initial-loading" };
    }

    // Empty - no messages (only show after delay has passed)
    if (visibleMessages.length === 0 && !isTransitioning && !isLoading && canShowEmptyState) {
      return { type: "empty" };
    }

    // No messages but delay hasn't passed yet - show skeleton
    if (visibleMessages.length === 0) {
      return { type: "initial-loading" };
    }

    // Has messages
    return { type: "messages" };
  }, [
    isLoading,
    conversationUnavailable,
    visibleMessages.length,
    isTransitioning,
    canShowEmptyState,
  ]);

  // Auto-navigate away when conversation not found (after a brief 300ms settle
  // delay — avoids a flash on a transient empty frame). The SINGLE exit path:
  // routes through handleNavigateAway (canGoBack? back : replace), same as the
  // block/delete subscription, so a miss never stacks a duplicate tabs screen.
  useEffect(() => {
    if (contentState.type === "not-found") {
      const timer = setTimeout(() => {
        handleNavigateAway("conversation not found");
      }, 300);
      return () => clearTimeout(timer);
    }
  }, [contentState.type, handleNavigateAway]);

  // ===========================================
  // CONTENT RENDERER
  // ===========================================

  /**
   * Padding that turns "centre of the container" into "centre of the screen"
   * for the states that fill the list instead of it — empty, loading,
   * not-found.
   *
   * They live inside `messagesContainer`, which is pulled COMPOSER_OVERLAP
   * (500pt) below the top of the composer so the chat can scroll through its
   * translucent bar, and whose top runs under the floating header. So
   * `justifyContent: "center"` centred them in a box that reaches far past both
   * edges of what the reader sees — "No messages yet" sat about 250pt too low.
   *
   * Cancelling both ends leaves exactly the band a reader can see, and the
   * centring lands where the word promises. Same reasoning as the jump
   * landing — the container has never been the screen.
   */
  const centeredInView = {
    paddingTop: topChromeHeight,
    paddingBottom: COMPOSER_OVERLAP,
  };

  const renderMessageContent = () => {
    switch (contentState.type) {
      case "initial-loading":
      case "transitioning":
        // Skeleton placeholder so a cold/uncached conversation (or a room switch)
        // never shows a blank screen while it loads/decrypts. A cached chat paints
        // its real messages synchronously from the warm window cache and never
        // reaches this state, so there's no flash on the common path.
        return <ChatSkeleton />;

      case "not-found":
        return (
          <View style={[styles.centerContainer, centeredInView]}>
            <Text style={[styles.errorText, { color: theme.colors.text }]}>
              Conversation not found
            </Text>
          </View>
        );

      case "empty":
        return (
          <View style={[styles.emptyContainer, centeredInView]}>
            <Text style={[styles.emptyText, { color: theme.colors.textSecondary }]}>
              No messages yet
            </Text>
            <Text style={[styles.emptySubtext, { color: theme.colors.textSecondary }]}>
              Start the conversation!
            </Text>
          </View>
        );

      case "messages":
        // Whole window still encrypted (freshly joined member, key in
        // flight) → one simple spinner instead of a screen of locked bubbles.
        if (allPendingDecrypt) {
          return (
            <View style={[styles.centerContainer, centeredInView]}>
              <Spinner size={36} tone="brand" />
              <Text
                style={[styles.loadingText, { color: theme.colors.textSecondary, marginTop: 12 }]}
              >
                Loading messages…
              </Text>
            </View>
          );
        }
        return (
          <FlatList
            // A REPLACED window is a new list: a jump or the way back
            // to the newest remounts it on the window it opens, instead of asking
            // it to hold a position in rows it no longer has.
            key={`${effectiveConversationId}:${viewEpoch}`}
            ref={flatListRef}
            // How much the list renders at once (profiled). React Native's defaults
            // render 21 screens around the view, so a reopened chat whose window came from the
            // cache (43 rows) rendered every bubble in its first commits and held the JS thread
            // for seconds; every database answer waited behind it. A screenful first, then small
            // batches, a few screens around the view. A jump scrolls to a row a few from the
            // window's newest end (useMessages), inside the first render.
            initialNumToRender={CHAT_LIST_INITIAL_ROWS}
            maxToRenderPerBatch={CHAT_LIST_BATCH_ROWS}
            windowSize={CHAT_LIST_WINDOW_SCREENS}
            // The list's own frame — the only measurement the jump needs to
            // land a message where the reader can see it. Written to a ref
            // rather than state: nothing renders from it, and a jump reads it
            // when it happens.
            onLayout={event => {
              listHeightRef.current = event.nativeEvent.layout.height;
            }}
            data={messagesWithSeparators}
            keyExtractor={item => item.key}
            onScroll={event => {
              const offset = event.nativeEvent.contentOffset.y;
              onScrollPositionChange(offset);
              // "New messages" divider hides once the user has read the last
              // message — i.e. scrolled (by their own drag) back to the bottom
              // (inverted list → offset ≈ 0). Gated on a real user drag so the
              // programmatic open positioning never clears it.
              if (unreadAnchorId && unreadUserScrolledRef.current && offset <= 80) {
                dismissAnchor();
              }
            }}
            onScrollBeginDrag={() => {
              unreadUserScrolledRef.current = true;
              // The reader is driving again — the banner goes back to following.
              pinnedBannerFollowsScrollRef.current = true;
              // And a jump's hold on the automatic follow ends.
              releaseFollowHold();
            }}
            scrollEventThrottle={16}
            viewabilityConfigCallbackPairs={viewabilityConfigCallbackPairs}
            renderItem={renderListItem}
            inverted
            contentContainerStyle={[
              styles.messageListContent,
              // Dynamic paddingBottom for header + room slider (inverted list = top of screen)
              {
                paddingBottom: topChromeHeight,
                // Visual BOTTOM gap (inverted list) — and NOTHING more.
                //
                // This used to be `100 + insets.bottom`, with a taller variant
                // for the reply bar, because the composer floated ABSOLUTELY
                // over the list and the list had to reserve room for something
                // it could not see. That reservation duplicated the safe-area
                // inset the composer was already paying for, which is why the
                // gap looked far larger on Android (3-button nav = large bottom
                // inset) than on iOS (home indicator).
                //
                // The composer is a real sibling, so the list now ends
                // exactly where the composer begins and the reply bar takes its
                // own space. Nothing is left to reserve; this is just breathing
                // room.
                //
                // 40 is not a fresh guess — it is what the old arrangement
                // actually produced, recovered by subtracting the composer's
                // height from the reservation:
                //
                //   (100 + insets.bottom) - (48 + inputBottomPadding + 8)
                //     Android (inputBottomPadding = insets.bottom + 12) -> 32
                //     iOS     (inputBottomPadding = insets.bottom +  4) -> 40
                //
                // The insets cancel, which is the whole point: the gap never
                // depended on the safe area, only on the arithmetic around it.
                // One constant now serves both platforms, and the two land on
                // iOS's 40 rather than splitting the difference — Android being
                // the tighter of the two was itself a side effect of that
                // formula, not a decision anyone made.
                //
                // The search-mode override that used to SHRINK the reservation
                // is gone for the same reason: there is nothing left to shrink.
                paddingTop: MESSAGE_LIST_BOTTOM_PADDING,
              },
            ]}
            showsVerticalScrollIndicator={false}
            onEndReached={handleEndReached}
            onEndReachedThreshold={0.5}
            // The newer edge of a window opened by a jump: paged in as the
            // reader scrolls down, the anchor below keeping what is on screen
            // where it is while the rows arrive above it.
            onStartReached={handleStartReached}
            onStartReachedThreshold={0.5}
            keyboardShouldPersistTaps="handled"
            removeClippedSubviews={false}
            automaticallyAdjustContentInsets={false}
            // Every merge into the window — older rows appended, newer rows
            // prepended — leaves what the reader is looking at in place. The
            // inversion is a transform on the scroll view and its cells, so the
            // native anchor works in data order.
            // The autoscroll to the newest row is for the LIVE window only: in a
            // window opened by a jump it would carry the reader into each newer
            // page as it lands, and on into the next.
            maintainVisibleContentPosition={
              isLive
                ? { minIndexForVisible: 0, autoscrollToTopThreshold: 100 }
                : { minIndexForVisible: 0 }
            }
            // Owned by useChatScroll, which holds the retry this has to
            // re-enter. Inlined here it could only walk to the measured
            // frontier and stop, leaving the list part-way to the message with
            // nothing logged — RN reports THIS failure by calling the handler
            // and returning, never by throwing, so the catch-based retry never
            // saw it.
            onScrollToIndexFailed={handleScrollToIndexFailed}
            // A removed device is not at the start of the conversation: it may
            // read no further back, so it claims neither end.
            // The newer edge of a window opened by a jump: more is coming as the
            // reader scrolls down, and "jump to latest" is always one tap away.
            ListHeaderComponent={
              newerEdge === "live" ? null : (
                <View style={styles.loadingMoreContainer}>
                  <Spinner size={20} tone="brand" style={styles.loadingMoreIndicator} />
                  <Text style={[styles.loadingText, { color: theme.colors.textSecondary }]}>
                    Loading newer messages...
                  </Text>
                </View>
              )
            }
            ListFooterComponent={
              hasMore && olderFillFailed ? (
                // The older side is not on this device and could not be fetched:
                // said, and offered again — not a spinner for a page that is not
                // on its way.
                <Pressable
                  style={styles.loadingMoreContainer}
                  onPress={() => void loadMoreMessages()}
                  accessibilityRole="button"
                >
                  <Text style={[styles.loadingText, { color: theme.colors.textSecondary }]}>
                    Couldn't load older messages. Tap to try again.
                  </Text>
                </Pressable>
              ) : hasMore ? (
                <View style={styles.loadingMoreContainer}>
                  <Spinner size={20} tone="brand" style={styles.loadingMoreIndicator} />
                  <Text style={[styles.loadingText, { color: theme.colors.textSecondary }]}>
                    Loading older messages...
                  </Text>
                </View>
              ) : thisDeviceStopped ? null : visibleMessages.length > 0 ? (
                <View style={styles.startOfConversationContainer}>
                  <Text style={[styles.startText, { color: theme.colors.textSecondary }]}>
                    Start of conversation
                  </Text>
                  {/* Encryption is true of every conversation, so it is stated
                      here once rather than on a per-contact badge, where its
                      absence would read as "this one is not encrypted". */}
                  <EncryptionNotice onPress={openProtectionSheet} />
                </View>
              ) : null
            }
          />
        );
    }
  };

  // ===========================================
  // MAIN RENDER - SINGLE CONSISTENT TREE
  // ===========================================

  // THE ENCRYPTION GUARD THAT USED TO WRAP THIS IS GONE WITH THE v1 STACK.
  //
  // It asked whether this account held a share of the group's shared key and,
  // failing that, covered the whole chat with a warning about permissions. v2
  // has no such share to hold: a message either opens or names precisely why it
  // does not — waiting for a sender key, waiting for an archive key, refused by
  // the chain — and each of those is shown on the ROW it concerns rather than
  // over the entire conversation. A banner that blames permissions for a key
  // still in flight was wrong more often than it was right.
  return (
    <>
      <Stack.Screen options={{ headerShown: false }} />
      <ChatBackground
        conversationId={id || undefined}
        conversationType={
          displayConversation?.conversation_type as "DIRECT" | "GROUP" | "CHANNEL" | undefined
        }
        groupBackgroundId={displayConversation?.background_id ?? null}
        userId={userId}
        style={styles.backgroundImage}
      >
        <View style={styles.container}>
          {/* Header - shows room name when room is selected, otherwise group name */}
          <ChatHeader
            title={effectiveHeaderTitle}
            subtitle={headerSubtitle}
            // The avatar stays the GROUP's, so its fallback initial must come
            // from the group's plain name — not from effectiveHeaderTitle,
            // which is "<emoji> <room name>" while a room is open.
            avatarName={headerTitle}
            avatarUrl={headerAvatarUrl}
            onBackPress={() => {
              console.log("[ChatScreen] Back button pressed");
              Keyboard.dismiss();
              if (router.canGoBack()) {
                router.back();
              } else {
                console.log("[ChatScreen] Cannot go back, redirecting to home");
                router.replace("/(tabs)");
              }
            }}
            onProfilePress={() => {
              // Dedup of a fast double-tap (and of an impatient re-tap while the
              // screen is still transitioning in) lives in useGuardedRouter, which
              // now drops any push whose destination is already the active route.
              let dest: string | null = null;
              if (displayConversation?.conversation_type === "DIRECT" && otherUser?.user_id) {
                dest = `/profile/${otherUser.user_id}?fromConversation=${id}`;
              } else if (displayConversation?.conversation_type === "GROUP" && id) {
                dest = `/group/${id}`;
              }
              if (!dest) return;
              router.push(dest as never);
            }}
            conversationId={displayConversation?.conversation_type === "GROUP" ? id : undefined}
            userId={
              displayConversation?.conversation_type === "DIRECT"
                ? otherUser?.user_id
                : userId || undefined
            }
            encryptionKey={headerAvatarEncryptionKey}
            isUserAvatar={headerIsUserAvatar}
            isGroupAvatar={displayConversation?.conversation_type === "GROUP"}
            statusColor={headerStatusColor}
            showStatusDot={headerStatusShowDot}
            avatarVariant={
              displayConversation?.conversation_type === "GROUP" ? "rounded" : "circular"
            }
            onVoiceCall={callPeerId ? () => void startHeaderCall("AUDIO") : undefined}
            onVideoCall={callPeerId ? () => void startHeaderCall("VIDEO") : undefined}
            // The chat's search, in every chat: a DM's moved here from the profile.
            onSearch={() => {
              Keyboard.dismiss();
              setIsSearchOpen(true);
            }}
            hasActiveCall={isGroupChat && hasActiveCall}
            onJoinCall={handleRejoinCall}
            liveDotOpacity={liveDotOpacity}
          />

          {/* Room Slider - only for groups with rooms */}
          {isGroupChat && rooms.length > 0 && displayConversation && (
            <RoomSlider
              rooms={rooms}
              selectedRoomId={selectedRoomId}
              onSelectRoom={handleRoomSelect}
              generalUnreadCount={generalUnreadCount}
              generalUnreadReactionCount={generalUnreadReactionCount}
            />
          )}

          {/* Safety-number notice — the first thing below the header,
                because it is a statement about who this conversation is with.
                DMs only, so it never competes with the room slider. */}
          <SafetyNumberBanner
            peerUserId={safetyBannerPeerId}
            top={insets.top + (Platform.OS === "android" ? 56 : 60)}
            onPress={() => router.push(`/profile/verify/${otherUser?.user_id}`)}
          />

          {/* Pinned message banner — floats below the absolute
                header (+ room slider when present) over the inverted list. */}
          {pinnedMessages.length > 0 && (
            <PinnedMessageBanner
              pins={pinnedMessages}
              // Before the first scroll report, the newest pin — the reader is
              // at the bottom of an inverted list, which is where it belongs.
              // Resolved every render, so a renumbering moves the number
              // without moving which pin is named. An id that is no longer
              // pinned falls back to the newest, same as before the first
              // scroll report.
              // Rounded, and only on a real change: measured heights are
              // fractional and jitter by hundredths between layouts, and each
              // distinct value would re-render the list for a difference
              // nobody can see.
              onHeightChange={height =>
                setPinnedBannerHeight(prev => {
                  const next = Math.round(height);
                  return prev === next ? prev : next;
                })
              }
              activeIndex={pinnedBannerActiveIndex}
              // The jump lands the reader on that pin, and the scroll report
              // that follows names the same one — so the tap and the scroll
              // agree instead of overwriting each other.
              onAdvance={messageId => {
                pinnedBannerFollowsScrollRef.current = false;
                setPinnedBannerMessageId(messageId);
              }}
              canManage={canPinMessages}
              onJump={messageId => jumpToTargetMessage(messageId, { pin: true })}
              onUnpin={messageId => void unpinMessageAction(messageId)}
              top={
                isGroupChat && rooms.length > 0
                  ? // group WITH rooms: pinned sits below the room slider
                    insets.top + (Platform.OS === "android" ? 110 : 114)
                  : // DM or group WITHOUT rooms: 8px below the header — the same
                    // 8px gap the room slider uses, so the first element below the
                    // header is always 8px down whatever it is, plus the
                    // safety-number notice when that is occupying the slot.
                    insets.top +
                    (Platform.OS === "android" ? 56 : 60) +
                    (safetyBannerVisible ? SAFETY_BANNER_HEIGHT + 8 : 0)
              }
            />
          )}

          {/* Message Content - animated container */}
          <View
            style={styles.messagesContainer}
            // No CAPTURE handler here. An Android-only
            // `onStartShouldSetResponderCapture` used to call `Keyboard.dismiss()`
            // on EVERY touch in the conversation — a tap on a bubble, a
            // long-press to reply or react, the first frame of a scroll — so the
            // keyboard closed under anything the reader touched. A capture
            // handler runs before the bubbles are asked, which is why it could
            // not tell them apart from the empty list.
          >
            <Animated.View
              style={[styles.flexOne, messageListAnimatedStyle]}
              // A tap on the EMPTY part of the conversation closes the keyboard,
              // on Android and iOS.
              //
              // In the BUBBLE phase, so the deepest view that wants the touch
              // gets it first: a bubble is a Pressable and claims its tap and
              // its long-press, which therefore leave the keyboard alone; the
              // rows, the separators and the list's own empty area claim
              // nothing, and the touch reaches this view. A scroll is not a tap:
              // the native scroll view takes the gesture over and this view's
              // touch is terminated, never released, so scrolling dismisses
              // nothing (as on iOS).
              //
              // The list's `keyboardShouldPersistTaps="handled"` alone did not do
              // it on Android: React Native's ScrollView claims a tap to blur the
              // input only while it believes a keyboard is open
              // (`_keyboardIsDismissible`), and on Android 11+ it believes that
              // only from its `keyboardDidShow`/`keyboardDidHide` events, which
              // the root view derives from global layout passes of the app's
              // window. Under KeyboardProvider (edge to edge) the window is never
              // resized by the keyboard, and while an editor's Dialog window
              // holds the keyboard the app's window sees none, so those events
              // are missed and the list declined the tap. `Keyboard.dismiss()`
              // asks only which input is focused, which is what the old capture
              // handler relied on — here, for the touches nothing else took.
              //
              // ONLY WHILE A KEYBOARD IS UP. Taken with the
              // keyboard down, every touch the bubbles left became this view's
              // JS responder, and on both platforms the list then scrolled only
              // some of the time: "with the keyboard open it scrolls, closed it
              // sticks" — open, the ScrollView claims the touch itself to blur
              // the input and this view never held it. With no keyboard there is
              // nothing to dismiss, so nothing is taken. Asked of
              // keyboard-controller, whose state comes from the window's insets
              // (the RN Keyboard events are the ones missed under edge to edge).
              onStartShouldSetResponder={() => KeyboardController.isVisible()}
              onResponderTerminationRequest={() => true}
              onResponderRelease={() => Keyboard.dismiss()}
            >
              <HistoryOpeningsContext.Provider value={historyOpenings}>
                {renderMessageContent()}
              </HistoryOpeningsContext.Provider>
            </Animated.View>

            {searchState.phase !== "idle" && (
              <ChatSearchResults
                state={searchState}
                viewerUserId={userId ?? null}
                topInset={topChromeHeight}
                onSelect={messageId => {
                  closeSearch();
                  jumpToTargetMessage(messageId);
                }}
              />
            )}

            {/* Scroll Down Button. Bottom is computed from the live
                  safe-area inset so the gap above the send button matches
                  the gap between stacked floating buttons on every device. */}
            {(() => {
              const floatingBase = FLOATING_BUTTON_BASE_BOTTOM;
              const scrollDownBottom =
                floatingBase +
                (!isKeyboardOpen && unreadMentionCount > 0 ? FLOATING_BUTTON_STACK_OFFSET : 0) +
                (!isKeyboardOpen && unreadCount > 0 ? FLOATING_BUTTON_STACK_OFFSET : 0);
              const reactionStackBottom =
                unreadMentionCount > 0 ? floatingBase + FLOATING_BUTTON_STACK_OFFSET : undefined;
              return (
                <>
                  {(shouldShowScrollButton || !isLive) && (
                    <View style={[styles.scrollDownButtonContainer, { bottom: scrollDownBottom }]}>
                      <ChatScrollDownButton
                        onPress={scrollToBottom}
                        newMessagesCount={newMessagesCount}
                      />
                    </View>
                  )}
                  <MentionNotification
                    visible={unreadMentionCount > 0 && !isKeyboardOpen}
                    count={unreadMentionCount}
                    onPress={handleUnreadMentionPress}
                    onLongPress={handleReadAllMentions}
                    style={{ bottom: floatingBase }}
                  />
                  <ReactionNotification
                    visible={unreadCount > 0 && !isKeyboardOpen}
                    emoji={unreadReactions[0]?.emoji || "❤️"}
                    count={unreadCount}
                    onPress={handleUnreadReactionPress}
                    onLongPress={handleReadAllReactions}
                    style={{ bottom: reactionStackBottom ?? floatingBase }}
                  />
                </>
              );
            })()}
          </View>

          {/* Selection Action Bar - shown when in selection mode */}
          {isSelectionMode && (
            <SelectionActionBar
              selectedCount={selectedCount}
              totalCount={deletableMessageIds.length}
              onDelete={handleBulkDelete}
              onCancel={exitSelectionMode}
              onSelectAll={handleSelectAll}
              isDeleting={isBulkDeleting}
            />
          )}

          {/* Chat Input or in-chat Search Bar — same KeyboardAvoidingView
                slot so whichever is rendered sits above the keyboard. The
                composer and the search input never coexist; the search bar
                takes over the slot while `isSearchOpen` is true.

                NOTHING here measures the composer, and nothing should. It is in
                flow, so `messagesContainer` is already sized against it — the
                bottom of the list's box IS the top of the composer, tracked by
                layout for free. Feeding a measured height back in applied that
                height a SECOND time, a frame later, and the newest message
                bounced on every size change: opening the mention list, deleting,
                pasting. See COMPOSER_OVERLAP for the whole story.

                Do not wrap this in a view either. onLayout reports coordinates
                relative to the PARENT, and this KAV works out how far it sits
                from the bottom of the screen from its own `y`; a wrapper made
                that read 0, so it computed no lift and the input stayed behind
                the keyboard — measured at y 2209-2325 on a 2424-tall screen. */}
          {/* The composer's lift is the keyboard's height as keyboard-controller's
                provider animates it, and nothing else (ComposerLift): both
                KeyboardAvoidingViews kept per-instance state that went stale when an
                iPhone came back by a notification's tap, a keyboard-sized gap with every
                keyboard value at 0. */}
          {!isSelectionMode && (
            <ComposerLift
              // The composer keeps a CONSTANT bottom padding on both platforms
              // (ChatInput: insets.bottom + 12 on Android, + 4 on iOS), so its row
              // never re-lays itself out with the keyboard and this lift alone moves
              // it; the offset cancels the padding's excess over 16 while a keyboard
              // is up. iOS used to switch the padding to 16 instead, and the field
              // animated apart from its buttons (iPhone). ONLY
              // for the composer: the search bar (same slot) has its own padding,
              // so it keeps offset 0.
              offset={
                isSearchOpen ? 0 : -(insets.bottom + (Platform.OS === "android" ? 12 : 4) - 16)
              }
            >
              {isSearchOpen ? renderSearchInput() : renderInputArea()}
            </ComposerLift>
          )}

          {/* Context Menu */}
          {selectedMessage && (
            <MessageContextMenu
              visible={contextMenuVisible}
              onClose={closeContextMenu}
              onSelectEmoji={emoji => handleAddReaction(emoji, handleReaction)}
              onCopy={handleCopyMessage}
              onDelete={() => handleDeleteMessage(handleAnimatedDelete)}
              onEdit={handleEditMessage}
              onSeenBy={isGroupChat ? () => handleSeenBy(handleShowReceipts) : undefined}
              onSelect={() => {
                if (selectedMessage?.message_id) {
                  enterSelectionMode(selectedMessage.message_id);
                }
              }}
              // A read-only room offers a member no Reply: a reply is a post.
              onReply={mayPostHere ? handleReplyToMessage : undefined}
              onPin={() => {
                if (selectedMessage?.message_id) {
                  void pinMessageAction(selectedMessage.message_id);
                }
              }}
              onUnpin={() => {
                if (selectedMessage?.message_id) {
                  void unpinMessageAction(selectedMessage.message_id);
                }
              }}
              showPin={
                canPinMessages &&
                selectedMessage.content_type !== "SYSTEM" &&
                !isMessagePinned(selectedMessage.message_id)
              }
              showUnpin={canPinMessages && isMessagePinned(selectedMessage.message_id)}
              isFromUser={selectedMessage.sender_id === userId}
              canDelete={canUserDeleteMessage(selectedMessage)}
              canEdit={canEdit}
              colorScheme="dark"
              messageText={
                (selectedMessage as any).decrypted_content ||
                selectedMessage.encrypted_content ||
                ""
              }
              messageImageUri={selectedImageUri || undefined}
              isAttachment={["AUDIO", "IMAGE", "VIDEO", "FILE"].includes(
                selectedMessage.content_type,
              )}
              onSaveSuccess={() => {
                setShowSaved(true);
                setTimeout(() => setShowSaved(false), 1500);
              }}
            />
          )}

          {/* Edit: the full-screen editor, prefilled with the message */}
          <MessageEditor
            visible={editModalVisible}
            initialContent={editingMessageContent}
            onSave={handleSaveEdit}
            onCancel={handleCancelEdit}
          />

          {/* What this chat protects: opened by the encryption notice, once the
                chat's kind is known (a group's is one local read away). */}
          {protectionKind ? (
            <ChatProtectionSheet
              visible={protectionSheetOpen}
              kind={protectionKind}
              peerName={protectionKind === "direct" ? knownPeerName(otherUser) : null}
              onVerifyPress={protectionKind === "direct" && verifyPeerId ? openVerify : undefined}
              onClose={closeProtectionSheet}
            />
          ) : null}

          {/* Toast overlays */}
          <ChatToast message="Copied" visible={showCopied} />
          <ChatToast message="Saved" visible={showSaved} />
        </View>
      </ChatBackground>
    </>
  );
}
