import { uploadPhaseOf } from "@/shared/uploadProgress";
import { clockTimeOf } from "@/shared/formatters/time";
import type { Message, User } from "@/db/types";
import { getTierColor, getTierDisplayName } from "@/features/subscription";
import type { Tier } from "@/features/subscription/types";
import { useTheme } from "@/ui/theme";
import { READ_TICK_ON_OWN_BUBBLE } from "@/ui/MessageStatusIndicator/statusMark";
import { AttachmentBubble } from "@/ui/AttachmentBubble/AttachmentBubble";
import { AttachmentGrid } from "@/ui/AttachmentGrid";
import { MAX_IMAGE_WIDTH } from "@/ui/AttachmentBubble/AttachmentBubble.styles";
import {
  isDeletedUser,
  DELETED_ACCOUNT_LABEL,
  peerDisplayName,
  knownPeerName,
  isMissingProfilePlaceholder,
  NAME_NOT_SHARED_TITLE,
  NAME_NOT_SHARED_MESSAGE,
} from "@/shared/formatters/userDisplay";
import { showAlert } from "@/shared/alert";
import { DocumentBubble } from "@/ui/DocumentBubble/DocumentBubble";
import {
  DOCUMENT_CARD_WIDTH,
  DOCUMENT_CARD_SENT_BG,
} from "@/ui/DocumentBubble/DocumentBubble.styles";
import { ReceivedBubbleSurface } from "@/ui/MessageBubble/ReceivedBubbleSurface";
import { MessageReactions } from "@/ui/MessageReactions/MessageReactions";
import { MessageStatusIndicator } from "@/ui/MessageStatusIndicator/MessageStatusIndicator";
import { ReplyPreview } from "@/ui/ReplyPreview";
import type { ReplyQuote } from "@/presentation/hooks/quotedMessages";
import { UserAvatar } from "@/ui/UserAvatar";
import { IconSymbol } from "@/ui/IconSymbol";
import { VoiceMemoBubble } from "@/ui/VoiceMemoBubble/VoiceMemoBubble";
import { UnavailableMedia } from "@/ui/UnavailableMedia/UnavailableMedia";
import { tryGetLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { Text, View, FlatList, Pressable, StyleSheet } from "react-native";
import { LockAwareModal } from "@/ui/LockAwareModal";
import {
  fireHaptic,
  Pressable as PressablePrimitive,
  ReduceMotion,
  useReducedMotion,
} from "@/ui/motion";
import { motion } from "@/ui/theme/motion";
import { BlurView } from "expo-blur";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import Animated, {
  FadeInLeft,
  FadeInRight,
  useSharedValue,
  useAnimatedStyle,
  withSpring,
  withTiming,
  withSequence,
  withRepeat,
  runOnJS,
  interpolate,
  interpolateColor,
  Extrapolate,
  cancelAnimation,
} from "react-native-reanimated";
import { createStyles } from "./MessageBubble.styles";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import { useMessageDeleteAnimation } from "./useMessageDeleteAnimation";
import { shutRowText } from "./shutRowCopy";
import { useDecryptReveal } from "./useDecryptReveal";
import { revealFits } from "./decryptReveal";
import { DecryptRevealText } from "./DecryptRevealText";
import { PrivacyShield } from "@/features/touchReveal";
import { LinkPreviewCard } from "@/ui/LinkPreviewCard/LinkPreviewCard";
import type { DecryptedMessage } from "@/presentation/hooks/useMessages.types";
import type { RetryDisplay } from "@/presentation/hooks/shutFlags";
import { resolveUserAvatarInfo } from "@/shared/avatarContext";
import { editLabelOf } from "@/shared/editState";

const hasGlassSupport = isLiquidGlassAvailable();

/** What came of asking the sender again, one sentence per fact. */
const RETRY_LINE: Record<RetryDisplay, string> = {
  asking: "↻ Asked the sender to send it again",
  "sender-declined": "The sender's device could not send it again",
  "not-passed-on": "The request to send it again could not be passed on",
  unanswered: "The sender's devices did not answer in time",
  "too-late": "Too late to ask the sender again",
};

// Hoisted to MODULE scope so this (large) URL regex compiles ONCE at load — not
// on every MessageBubble render. Recompiling it per render was a real per-row
// CPU cost while scrolling on Android. Used only via String.split / String.match
// (both safe with a shared /g regex; neither reads or mutates `lastIndex`).
const URL_COMMON_TLDS =
  "com|org|net|io|co|app|dev|me|info|biz|xyz|tech|online|site|ai|gg|tv|cc|ws|fm|to|ly|im|us|uk|eu|de|fr|es|it|ru|cn|jp|kr|br|au|ca|nl|gr|be|ch|at|se|no|pl|pt";
const URL_PATTERN = new RegExp(
  `((?:https?|tg|telegram|mailto|tel|sms|whatsapp|viber|line|snapchat|instagram|fb|twitter|maps|waze):\\/\\/[^\\s<>"{}|\\\\^\\x60\\[\\]]+|(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?\\.)+(?:${URL_COMMON_TLDS})(?:\\/[^\\s<>"{}|\\\\^\\x60\\[\\]]*)?)`,
  "gi",
);

/**
 * Calm placeholder for a message whose group key hasn't synced to this
 * device yet (freshly joined/invited member). A gently pulsing skeleton bar reads
 * as "loading" and stays clean when many locked messages stack up — far better
 * than the same technical "Unable to decrypt" text repeated down the whole chat.
 * Self-contained (owns its animation) so it doesn't perturb MessageBubble's hooks.
 * Resolves on its own the moment applyGroupKeyCreated stores the share.
 * Under reduced motion the pulse stops at its resting value.
 */
const SKELETON_RESTING = 0.55;

function DecryptingSkeleton({ tint }: { tint: string }): React.ReactElement {
  const reduced = useReducedMotion();
  const pulse = useSharedValue(reduced ? SKELETON_RESTING : 0.35);
  useEffect(() => {
    if (reduced) {
      cancelAnimation(pulse);
      pulse.value = SKELETON_RESTING;
      return;
    }
    pulse.value = 0.35;
    pulse.value = withRepeat(withTiming(0.75, { duration: motion.duration.slow * 2 }), -1, true);
    return () => cancelAnimation(pulse);
  }, [pulse, reduced]);
  const style = useAnimatedStyle(() => ({ opacity: pulse.value }));
  return (
    <View style={{ paddingVertical: 2, gap: 6 }}>
      <Animated.View
        style={[{ height: 10, width: 150, borderRadius: 5, backgroundColor: tint }, style]}
      />
      <Animated.View
        style={[{ height: 10, width: 90, borderRadius: 5, backgroundColor: tint }, style]}
      />
    </View>
  );
}

interface MessageBubbleProps {
  message: Message;
  isFromUser: boolean;
  currentUserId?: string; // Current user's ID for decryption
  showAvatar?: boolean;
  senderUser?: User | null;
  /**
   * Server-authoritative tier for the sender: the
   * ONLY source of the badge. A peer's subscription never syncs to this device and
   * its local row holds no `preferences`, so the parent (useSenderTiers) resolves it
   * through the gated `user.tiers`.
   */
  senderTier?: Tier;
  onLongPress?: (message: Message) => void;
  onReactionPress?: (message: Message, emoji: string, isSelected: boolean) => void;
  /** Callback when user taps on reply preview to scroll to original message (by its id) */
  onReplyPress?: (messageId: string) => void;
  onAvatarPress?: (userId: string) => void;
  onDeleteAttachment?: (attachmentId: string) => void;
  isNextFromDifferentUser?: boolean; // If next message is from different user, add extra margin
  isGroupChat?: boolean;
  isFirstInSequence?: boolean;
  participants?: User[];
  /** Jump indicator "pop": a pushpin for a pinned-message jump, @ for a mention
   * jump. null for no pop (reply / reaction / push). */
  jumpIndicatorKind?: "pin" | "mention" | null;
  /** Pulse the message's reactions — set ONLY for a reaction jump. */
  reactionHighlight?: boolean;
  /** Whether this message is being deleted (triggers delete animation) */
  isDeleting?: boolean;
  /**
   * Callback when delete animation completes. Receives the messageId so the
   * parent (typically ChatScreen FlatList renderItem) can pass a stable
   * useCallback ref instead of an inline closure-per-row — keeps the bubble
   * memoizable across renders.
   */
  onDeleteAnimationComplete?: (messageId: string) => void;
  /** Whether to show receipts modal (triggered from context menu) */
  showReceiptsFromContextMenu?: boolean;
  /** Callback when receipts modal is closed */
  onCloseReceiptsFromContextMenu?: () => void;
  /** Whether multi-select mode is active */
  isSelectionMode?: boolean;
  /** Whether this message is currently selected */
  isSelected?: boolean;
  /** Callback to toggle selection of this message */
  onToggleSelection?: (messageId: string) => void;
  /** Whether current user can delete this message (based on permissions) */
  canDelete?: boolean;
  /**
   * The quote of the message this one replies to, or null when it is not a reply
   * A reply ALWAYS has one: the original itself when it is held, a
   * stub that still jumps to it when it is not.
   */
  replyQuote?: ReplyQuote | null;
  /** Callback when user taps on a link in the message */
  onLinkPress?: (url: string) => void;
  /** Callback when user long-presses a link in the message */
  onLinkLongPress?: (url: string) => void;
  /** "Send now" on a parked message of ours: the outbox tries it at once. */
  onSendNow?: () => void;
  /** "Send again" on a refused text of ours: its words as a new message. */
  onSendAgain?: (message: Message) => void;
}

function MessageBubbleInner({
  message,
  isFromUser,
  currentUserId,
  showAvatar = true,
  senderUser,
  senderTier,
  onLongPress,
  onReactionPress,
  onReplyPress,
  onAvatarPress,
  onDeleteAttachment,
  isNextFromDifferentUser = false,
  isGroupChat = false,
  isFirstInSequence = false,
  participants = [],
  jumpIndicatorKind = null,
  reactionHighlight = false,
  isDeleting = false,
  onDeleteAnimationComplete,
  showReceiptsFromContextMenu = false,
  onCloseReceiptsFromContextMenu,
  isSelectionMode = false,
  isSelected = false,
  onToggleSelection,
  canDelete = false,
  replyQuote,
  onLinkPress,
  onLinkLongPress,
  onSendNow,
  onSendAgain,
}: MessageBubbleProps) {
  const { theme } = useTheme();
  // "edited", or what became of this device's own edit: pending
  // while the server has not settled it, failed once refused.
  const editLabel = editLabelOf(message as DecryptedMessage);
  // Memoize so StyleSheet.create only runs when the theme actually changes, not
  // on every re-render of this (per-row) component.
  const styles = useMemo(() => createStyles(theme), [theme]);

  // Parse mentioned user ids ONCE per metadata change, not on every call of the
  // text renderer (it can run multiple times per message render). JSON.parse in
  // the render hot path was a per-row scroll cost.
  const mentionedUserIds = useMemo<string[]>(() => {
    try {
      if (typeof message.metadata === "string") {
        return JSON.parse(message.metadata).mentioned_user_ids || [];
      }
      if (message.metadata && typeof message.metadata === "object") {
        return (message.metadata as any).mentioned_user_ids || [];
      }
    } catch {
      // ignore parse errors → no mentions highlighted
    }
    return [];
  }, [message.metadata]);

  // The key that opens the sender's custom avatar: the canonical column, nowhere else.
  const senderAvatarInfo = useMemo(() => resolveUserAvatarInfo(senderUser), [senderUser]);

  // The quoted row, when this device holds and shows it (a stub has none).
  const replyToMessage =
    replyQuote &&
    (replyQuote.kind === "message" ||
      replyQuote.kind === "unopened" ||
      replyQuote.kind === "locked")
      ? replyQuote.message
      : null;

  // Get sender name for reply preview
  const replySenderName = useMemo(() => {
    if (!replyToMessage) return "";
    // Check if it's the current user's message
    if (replyToMessage.sender_id === currentUserId) {
      return "You";
    }
    // Find the sender in participants
    const sender = participants.find(p => p.user_id === replyToMessage.sender_id);
    return peerDisplayName(sender, isGroupChat);
  }, [replyToMessage, currentUserId, participants, isGroupChat]);

  // Delete animation. Internal bridge translates the no-arg hook callback
  // into the public messageId-shaped onDeleteAnimationComplete signature —
  // useMemo on message_id keeps the bridge stable across renders, so the
  // memoized hook below doesn't see ref churn.
  const messageIdForAnim = message.message_id;
  const handleAnimComplete = useCallback(() => {
    if (messageIdForAnim) onDeleteAnimationComplete?.(messageIdForAnim);
  }, [messageIdForAnim, onDeleteAnimationComplete]);
  const { animatedStyle: deleteAnimatedStyle, contentAnimatedStyle: deleteContentAnimatedStyle } =
    useMessageDeleteAnimation({
      isDeleting,
      onAnimationComplete: handleAnimComplete,
    });

  const [showReceiptsModal, setShowReceiptsModal] = useState(false);
  const receiptsOpenedRef = useRef(false);
  if (showReceiptsModal) receiptsOpenedRef.current = true;

  // Sync external prop with internal state (for context menu "Seen by" action)
  useEffect(() => {
    if (showReceiptsFromContextMenu) {
      setShowReceiptsModal(true);
    }
  }, [showReceiptsFromContextMenu]);

  // GROUP "Seen by" data — derived from per-participant read-state cursors
  // (the position of cp.last_read_message_id, `last_read_seq`, against the
  // message's `created_seq` — migrations 0067/0068). Loaded lazily when
  // the modal opens and refreshed when participants_changed fires. Replaces
  // the legacy per-message READ receipts model. NULL
  // when modal not open / not a group conversation.
  const [seenByParticipants, setSeenByParticipants] = useState<User[]>([]);
  useEffect(() => {
    const position = message.created_seq;
    if (!showReceiptsModal || !isGroupChat || !message.conversation_id || position == null) {
      return;
    }
    // `tryGetLocalFirstInfra()`, not `useInfra()`, on purpose: this is one
    // component per message, and `useInfra()` is one store subscription per
    // bubble, for a read that happens only when the "Seen by" modal opens. It
    // reads once, at that moment. Allowlisted by name in
    // tests/specs/infra-render-read.test.ts (NON_SUBSCRIBING_READS). Opened with
    // no infra, the modal has nothing to read.
    const infra = tryGetLocalFirstInfra();
    if (!infra) return;
    let cancelled = false;
    const load = async () => {
      const rows = await infra.db.getAll<{ user_id: string; cursor_seq: number | null }>(
        `SELECT cp.user_id, cp.last_read_seq AS cursor_seq
         FROM conversation_participants cp
         WHERE cp.conversation_id = ? AND cp.left_at IS NULL`,
        [message.conversation_id],
      );
      if (cancelled) return;
      const seenIds = new Set<string>();
      for (const r of rows) {
        if (!r.user_id || r.user_id === message.sender_id) continue;
        if (r.cursor_seq != null && r.cursor_seq >= position) seenIds.add(r.user_id);
      }
      const users = participants.filter(p => p.user_id && seenIds.has(p.user_id));
      setSeenByParticipants(users);
    };
    load();
    const off = infra.emitter.on(
      `participants_changed:${message.conversation_id}`,
      () => void load(),
    );
    return () => {
      cancelled = true;
      off();
    };
  }, [
    showReceiptsModal,
    isGroupChat,
    message.conversation_id,
    message.created_seq,
    message.sender_id,
    participants,
  ]);

  // Animation values for swipe-to-close
  const translateY = useSharedValue(0);
  const modalOpacity = useSharedValue(1);

  // Jump indicator: a pushpin (pinned-message jump) / @ (mention jump) pops in the
  // CENTER of the message, then fades. Absolute overlay — doesn't touch the
  // bubble's sizing. Driven by jumpIndicatorKind (source-specific, so it never
  // fires for reply/reaction jumps).
  const jumpPin = useSharedValue(0);
  const reducedMotion = useReducedMotion();
  useEffect(() => {
    // Only (re)start on becoming the target. Deliberately NO cleanup-cancel and NO
    // reset on isHighlighted=false: the jump highlight auto-clears at 700ms, but the
    // pin should keep showing for its full ~2s so it's still visible after a FAR
    // jump finishes scrolling. Letting the sequence run to completion does that.
    if (!jumpIndicatorKind) return;
    cancelAnimation(jumpPin);
    jumpPin.value = 0;
    jumpPin.value = withSequence(
      withTiming(1, { duration: motion.duration.normal }), // pop in
      withTiming(1, { duration: motion.duration.slow * 1.5 }), // hold
      withTiming(0, { duration: motion.duration.slow }), // fade out
    );
  }, [jumpIndicatorKind, jumpPin]);
  // Under reduced motion the pin only fades: no scale.
  const jumpPinStyle = useAnimatedStyle(() => ({
    opacity: jumpPin.value,
    transform: [{ scale: reducedMotion ? 1 : 0.5 + jumpPin.value * 0.6 }],
  }));
  // Mention jump: glow the LETTERS of the @self mention (a soft halo around the
  // glyphs, not a square background pill), driven by the same jumpPin pop value.
  const mentionGlowStyle = useAnimatedStyle(() => ({
    textShadowColor: interpolateColor(jumpPin.value, [0, 1], ["transparent", theme.colors.primary]),
    textShadowRadius: jumpPin.value * 9,
    textShadowOffset: { width: 0, height: 0 },
  }));

  // Reset animations when modal opens
  useEffect(() => {
    if (showReceiptsModal) {
      translateY.value = 0;
      modalOpacity.value = 1;
    }
  }, [showReceiptsModal]);

  const handleCloseReceipts = () => {
    setShowReceiptsModal(false);
    onCloseReceiptsFromContextMenu?.();
  };

  const panGesture = Gesture.Pan()
    .onUpdate(event => {
      translateY.value = event.translationY;
      modalOpacity.value = interpolate(
        event.translationY,
        [-200, 0, 200],
        [0.5, 1, 0.5],
        Extrapolate.CLAMP,
      );
    })
    .onEnd(event => {
      if (Math.abs(event.translationY) > 100 || Math.abs(event.velocityY) > 500) {
        const dest = event.translationY > 0 ? 1000 : -1000;
        translateY.value = withTiming(dest, { duration: motion.duration.normal }, () => {
          runOnJS(handleCloseReceipts)();
        });
        modalOpacity.value = withTiming(0, { duration: motion.duration.normal });
      } else {
        translateY.value = withSpring(0, motion.spring.settle);
        modalOpacity.value = withSpring(1, motion.spring.settle);
      }
    });

  const animatedModalStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: translateY.value }],
    opacity: modalOpacity.value,
  }));

  // Hoisted above the `if (hasDecryptError) return` early-return below so the
  // hook count stays stable when decrypt_error flips true→false after a group
  // key arrives async. Moving this useCallback after the early return caused
  // a Rules of Hooks violation (a MessageBubble crash).
  const renderTextWithMentionsAndLinks = useCallback(
    (text: string, color: string, keyPrefix: string = "") => {
      // Split text by URLs first, then handle mentions within each part. The URL
      // regex is the module-level URL_PATTERN (compiled once, not per render).
      const urlParts = text.split(URL_PATTERN);

      return urlParts.map((part, partIndex) => {
        // Check if this part is a URL
        if (part.match(URL_PATTERN)) {
          // Clean up trailing punctuation from URL
          const cleanUrl = part.replace(/[.,;:!?)]+$/, "");
          const trailingPunct = part.slice(cleanUrl.length);
          // Add https:// if no protocol (bare domain like anchat.io)
          const normalizedUrl = cleanUrl.includes("://") ? cleanUrl : `https://${cleanUrl}`;

          return [
            <Text
              key={`${keyPrefix}${partIndex}-link`}
              style={[
                styles.messageText,
                {
                  color: "#00CED1",
                  textDecorationLine: "underline",
                },
              ]}
              onPress={() => onLinkPress?.(normalizedUrl)}
              onLongPress={() => onLinkLongPress?.(normalizedUrl)}
            >
              {cleanUrl}
            </Text>,
            trailingPunct ? (
              <Text key={`${keyPrefix}${partIndex}-linkpunct`} style={{ color }}>
                {trailingPunct}
              </Text>
            ) : null,
          ];
        }

        // Handle mentions within non-URL parts
        // Split by mentions (@username)
        const mentionParts = part.split(/(@\S+?\b)/g);

        return mentionParts.map((mentionPart, mentionIndex) => {
          if (mentionPart.startsWith("@")) {
            // Remove punctuation from the end of the mention
            const cleanPart = mentionPart.replace(/[.,!?;:]+$/, "");
            const username = cleanPart.slice(1);
            const punctuation = mentionPart.slice(cleanPart.length);

            // Check if this is a valid participant
            const participant = participants.find(
              p =>
                p.username?.toLowerCase() === username.toLowerCase() ||
                p.display_name?.toLowerCase() === username.toLowerCase(),
            );

            // Style the @mention chip if this participant was explicitly mentioned.
            const participantUserId = participant?.user_id;
            if (participant && participantUserId && mentionedUserIds.includes(participantUserId)) {
              // On a MENTION jump, glow the chip that mentions the current user.
              const glowThisChip =
                jumpIndicatorKind === "mention" && participantUserId === currentUserId;
              return [
                <Animated.Text
                  key={`${keyPrefix}${partIndex}-${mentionIndex}-mention`}
                  style={[styles.mentionText, glowThisChip && mentionGlowStyle]}
                  onPress={() => onAvatarPress?.(participantUserId)}
                >
                  {cleanPart}
                </Animated.Text>,
                punctuation ? (
                  <Text key={`${keyPrefix}${partIndex}-${mentionIndex}-punct`}>{punctuation}</Text>
                ) : null,
              ];
            }
          }
          return <Text key={`${keyPrefix}${partIndex}-${mentionIndex}`}>{mentionPart}</Text>;
        });
      });
    },
    [
      mentionedUserIds,
      participants,
      currentUserId,
      onAvatarPress,
      onLinkPress,
      onLinkLongPress,
      jumpIndicatorKind,
      mentionGlowStyle,
      styles.mentionText,
      styles.messageText,
    ],
  );

  // I-6, the decrypt reveal: keyed on `decrypt_pending` alone (a key arrived),
  // never on `decrypt_locked` (the phone unlocking). A hook, so above the early
  // return below for the same reason as the callback above.
  const revealing = useDecryptReveal(Boolean((message as any).decrypt_pending));

  // The sender's badge is the server's word about the tier (`senderTier`, resolved through
  // the gated `user.tiers`). Nothing is read from the sender's local
  // `preferences`: no peer's row holds one any more, so a label drawn from it could only be
  // empty (the collection label is gone).
  const getTierInfo = (user: User | null | undefined) => {
    if (!user) return null;
    if (senderTier === "PREMIUM" || senderTier === "VIP") {
      const color = getTierColor(senderTier);
      if (color) return { label: getTierDisplayName(senderTier), color };
    }
    return null;
  };

  const renderSenderName = () => {
    // A sender this device holds no row for still has a name line: the placeholder, never a
    // bubble with no name (`peerDisplayName` draws a missing row as a group member).
    if (!isGroupChat || !isFirstInSequence || isFromUser) return null;

    const tier = getTierInfo(senderUser);
    // The name keeps the theme's text colour for every sender; only
    // the seal beside it carries the tier colour.
    const badgeColor = tier?.color;

    const senderDisplayName = peerDisplayName(senderUser ?? undefined, true);
    return (
      <View style={styles.senderNameContainer}>
        <PrivacyShield
          kind="text"
          textPlaceholderLength={Math.min(senderDisplayName?.length ?? 8, 16)}
        >
          {isMissingProfilePlaceholder(senderUser) ? (
            <Pressable
              onPress={() => showAlert(NAME_NOT_SHARED_TITLE, NAME_NOT_SHARED_MESSAGE)}
              accessibilityRole="button"
              accessibilityHint="Explains why this member's name is not shown"
            >
              <Text style={[styles.senderName, { color: theme.colors.text }]}>
                {senderDisplayName}
              </Text>
            </Pressable>
          ) : (
            <Text style={[styles.senderName, { color: theme.colors.text }]}>
              {senderDisplayName}
            </Text>
          )}
        </PrivacyShield>
        {!!badgeColor && (
          <PrivacyShield kind="avatar">
            <IconSymbol
              name="checkmark.seal.fill"
              size={12}
              color={badgeColor}
              style={styles.verifiedTick}
            />
          </PrivacyShield>
        )}
      </View>
    );
  };

  // Show encrypted placeholder for messages that failed to decrypt
  // This helps users see that messages exist but they don't have the key yet.
  // A TRANSIENT "group key not synced yet" (freshly joined/invited
  // member, doze-delayed key delivery) renders a self-healing "Waiting for the
  // group key…" loader instead of the alarming permanent-error text.
  const hasDecryptError = (message as any).decrypt_error;
  // The history is locked: drawn as waiting, the same skeleton,
  // never "Unable to decrypt"; the unlock re-reads the window and it opens.
  const isDecryptPending =
    (message as any).decrypt_pending || (message as any).decrypt_locked === true;
  // No session with the sender's device: waiting on the SENDER, said
  // in words with the retry line under it, never a skeleton.
  const isAwaitingSession = (message as any).decrypt_awaiting_session;
  // Written with primitives this build does not have. Not a spinner — waiting
  // changes nothing — and not "unable to decrypt", which sends the user looking
  // for a fault that is not there. The only true instruction is to update.
  const isUnsupportedSuite = (message as any).decrypt_unsupported;
  // Sealed before this device could read it. Not a failure and not
  // pending: the honest sentence is that this phone was not there yet.
  const isUnopenableHere = (message as any).decrypt_unopenable;
  // Sent while the sender's app did not know this device yet: the
  // device was there, so not "before this device".
  const isNotAddressedHere = (message as any).decrypt_not_addressed;
  // The server's copy expired before this device took it: the
  // message existed and is gone. Saying "unable to decrypt" would blame a key.
  const isExpiredHere = (message as any).decrypt_expired;
  // Sent from this device, with its text not kept here: no key will open it on
  // this device, so neither a spinner nor "unable to decrypt".
  const isOwnNotKept = (message as any).decrypt_own_not_kept;
  // Sent from a device its account removed afterwards: the
  // message is genuine and the device is gone — no key or decrypt problem.
  const isSenderRevoked = (message as any).decrypt_sender_revoked;
  const retryDisplay = (message as DecryptedMessage).retry_display;

  if (
    hasDecryptError ||
    isDecryptPending ||
    isAwaitingSession ||
    isUnsupportedSuite ||
    isUnopenableHere ||
    isNotAddressedHere ||
    isExpiredHere ||
    isOwnNotKept ||
    isSenderRevoked
  ) {
    const decryptBubbleInner = (
      <View style={styles.messageContentWrapper}>
        {isDecryptPending ? (
          <DecryptingSkeleton
            tint={isFromUser ? "rgba(255,255,255,0.35)" : "rgba(255,255,255,0.22)"}
          />
        ) : (
          <Text
            style={[
              styles.messageText,
              { color: isFromUser ? "#fff" : theme.colors.text, fontStyle: "italic" },
            ]}
          >
            {shutRowText({
              unsupportedSuite: isUnsupportedSuite,
              unopenableHere: isUnopenableHere,
              notAddressedHere: isNotAddressedHere,
              expiredHere: isExpiredHere,
              ownNotKept: isOwnNotKept,
              senderRevoked: isSenderRevoked,
              awaitingSession: isAwaitingSession,
            })}
          </Text>
        )}
        {retryDisplay ? (
          // What came of asking the sender again: its own line, so the
          // reason the message is shut stays said above it.
          <Text
            style={[
              styles.messageText,
              {
                color: isFromUser ? "rgba(255,255,255,0.6)" : theme.colors.textSecondary,
                fontStyle: "italic",
                fontSize: 12,
              },
            ]}
          >
            {RETRY_LINE[retryDisplay]}
          </Text>
        ) : null}
        <View style={styles.inlineStatusContainer}>
          <Text
            style={[
              styles.inlineMessageTime,
              { color: isFromUser ? "rgba(255,255,255,0.5)" : "rgba(255,255,255,0.4)" },
            ]}
          >
            {clockTimeOf(message.sent_at)}
          </Text>
        </View>
      </View>
    );
    return (
      <View
        style={[
          styles.messageContainer,
          isFromUser ? styles.userMessageContainer : styles.otherMessageContainer,
          isNextFromDifferentUser && { marginBottom: 12 },
        ]}
      >
        <View style={isFromUser ? styles.userMessageContent : styles.otherMessageContent}>
          {!isFromUser && showAvatar && (
            <View style={styles.messageAvatarContainer}>
              {senderUser ? (
                <Pressable onPress={() => onAvatarPress?.(message.sender_id)}>
                  <PrivacyShield kind="avatar" clipChildren>
                    <UserAvatar
                      displayName={knownPeerName(senderUser) ?? undefined}
                      avatarUrl={senderUser.profile_picture_url}
                      size="small"
                      userId={senderUser.user_id}
                      encryptionKey={senderAvatarInfo.encryptionKey}
                      isUserAvatar={senderAvatarInfo.isCustom}
                    />
                  </PrivacyShield>
                </Pressable>
              ) : (
                <View style={{ width: 32 }} />
              )}
            </View>
          )}
          {isFromUser ? (
            <View
              style={[
                styles.userBubble,
                styles.messageBubble,
                styles.userBubbleInner,
                { opacity: 0.6 },
              ]}
            >
              {decryptBubbleInner}
            </View>
          ) : (
            <ReceivedBubbleSurface
              style={[
                styles.otherBubble,
                styles.messageBubble,
                styles.otherBubbleInner,
                { borderRadius: 18, opacity: 0.6 },
              ]}
            >
              {decryptBubbleInner}
            </ReceivedBubbleSurface>
          )}
        </View>
      </View>
    );
  }

  // Simple "sent" animation: only animate optimistic outgoing messages
  // (avoids animating the whole history when opening the chat)
  const isOptimistic = Boolean((message as any).isOptimistic);
  const enteringAnimation =
    isFromUser && isOptimistic
      ? FadeInRight.duration(motion.duration.fast).reduceMotion(ReduceMotion.System)
      : !isFromUser && isOptimistic
        ? FadeInLeft.duration(motion.duration.fast).reduceMotion(ReduceMotion.System)
        : undefined;

  const handleLongPress = () => {
    // Don't show context menu in multi-select mode or while selecting text
    if (isSelectionMode) return;
    fireHaptic("light");
    onLongPress?.(message);
  };

  const handlePress = () => {
    // In selection mode, tap toggles selection (only for messages user can delete)
    if (isSelectionMode && message.message_id && canDelete) {
      onToggleSelection?.(message.message_id);
    }
  };

  const renderReceiptsModal = () => {
    // DM: no modal. Double-tick already conveys "read by the only other
    // participant"; opening a modal for a single name adds zero info.
    // Modal is GROUP-only.
    if (!isGroupChat) return null;

    // Filter participants whose read-state cursor (its position
    // `last_read_seq`, prefetched in `seenByParticipants`) covers this
    // message's position (`created_seq`). Excludes the message sender. No per-user
    // timestamps — per user direction we keep WHO not WHEN.
    const seenByList = seenByParticipants;

    const renderListContent = () => (
      <View
        style={[
          modalStyles.modalContent,
          !hasGlassSupport && { backgroundColor: "rgba(30, 30, 30, 0.95)" },
          { maxHeight: 320 }, // Show roughly 4 users before scrolling
        ]}
      >
        <View style={modalStyles.modalHeader}>
          <Text style={[modalStyles.modalTitle, { color: "#FFFFFF" }]}>Seen by</Text>
          {seenByList.length > 0 && (
            <View style={[modalStyles.modalCountCircle, { borderColor: theme.colors.primary }]}>
              <Text style={[modalStyles.modalCountText, { color: theme.colors.primary }]}>
                {seenByList.length}
              </Text>
            </View>
          )}
        </View>
        {seenByList.length === 0 ? (
          <View style={{ paddingVertical: 24, alignItems: "center" }}>
            <Text style={{ color: "rgba(255, 255, 255, 0.6)", fontSize: 15 }}>
              No one has seen this message yet
            </Text>
          </View>
        ) : (
          <FlatList
            data={seenByList}
            keyExtractor={(item: User) => item.user_id ?? item.username}
            contentContainerStyle={modalStyles.userList}
            showsVerticalScrollIndicator={false}
            renderItem={({ item: user }) => {
              const avatarInfo = resolveUserAvatarInfo(user);
              return (
                <PressablePrimitive
                  style={modalStyles.userItem}
                  feedback="overlay"
                  onPress={() => {
                    setShowReceiptsModal(false);
                    if (user.user_id) onAvatarPress?.(user.user_id);
                  }}
                >
                  <UserAvatar
                    displayName={
                      isDeletedUser(user)
                        ? DELETED_ACCOUNT_LABEL
                        : (knownPeerName(user) ?? undefined)
                    }
                    avatarUrl={user.profile_picture_url}
                    size="medium"
                    userId={user.user_id}
                    encryptionKey={avatarInfo.encryptionKey}
                    isUserAvatar={avatarInfo.isCustom}
                  />
                  <View style={modalStyles.userInfo}>
                    <Text style={[modalStyles.username, { color: "#FFFFFF" }]}>
                      {peerDisplayName(user, true)}
                    </Text>
                  </View>
                </PressablePrimitive>
              );
            }}
          />
        )}
      </View>
    );

    return (
      <LockAwareModal
        visible={showReceiptsModal}
        transparent
        animationType="fade"
        onRequestClose={handleCloseReceipts}
      >
        <BlurView intensity={80} tint="dark" style={StyleSheet.absoluteFill}>
          <Pressable style={modalStyles.modalOverlay} onPress={handleCloseReceipts}>
            <GestureDetector gesture={panGesture}>
              <Animated.View style={[modalStyles.modalContainer, animatedModalStyle]}>
                {hasGlassSupport ? (
                  <GlassView
                    style={modalStyles.modalBlur}
                    glassEffectStyle="regular"
                    tintColor="dark"
                    isInteractive={false}
                  >
                    {renderListContent()}
                  </GlassView>
                ) : (
                  <View style={modalStyles.modalBlur}>{renderListContent()}</View>
                )}
              </Animated.View>
            </GestureDetector>
          </Pressable>
        </BlurView>
      </LockAwareModal>
    );
  };

  const renderStatusIndicator = (
    size: number = 12,
    color: string = "#fff",
    showTime: boolean = false,
  ) => {
    const status = isFromUser ? (message as any).receiptStatus || "SENT" : undefined;

    if (!isFromUser && !showTime) return null;

    return (
      <View style={showTime ? { flexDirection: "row", alignItems: "center", gap: 4 } : undefined}>
        {showTime && (
          <>
            {editLabel && (
              <Text
                style={[
                  styles.inlineMessageTime,
                  {
                    color:
                      color === "#fff"
                        ? "rgba(255,255,255,0.5)"
                        : color === "#000"
                          ? "rgba(0,0,0,0.5)"
                          : "rgba(255,255,255,0.5)",
                    marginBottom: 0,
                    fontStyle: "italic",
                  },
                ]}
              >
                {editLabel}
              </Text>
            )}
            <Text
              style={[
                styles.inlineMessageTime,
                {
                  color:
                    color === "#fff"
                      ? "rgba(255,255,255,0.9)"
                      : color === "#000"
                        ? "rgba(0,0,0,0.7)"
                        : "rgba(255,255,255,0.7)",
                  marginBottom: 0,
                },
              ]}
            >
              {clockTimeOf(message.sent_at)}
            </Text>
          </>
        )}
        {isFromUser && (
          <MessageStatusIndicator
            status={status}
            color={color}
            // Read: the double check in a light teal that stands out on the own blue
            // bubble. It was the text's own colour, so a read message
            // looked like any other; the theme's teal did not show on the blue.
            primaryColor={READ_TICK_ON_OWN_BUBBLE}
            size={size}
            upload={uploadPhaseOf((message as any).attachments ?? [])}
          />
        )}
      </View>
    );
  };

  const renderParsedText = (content: string, color: string) => {
    const linkPreview = (message as DecryptedMessage).linkPreview;
    if (!content && !linkPreview) return null;

    return (
      <>
        {content ? (
          <PrivacyShield kind="text" textPlaceholderLength={Math.min(content.length, 24)}>
            {revealing && revealFits(content) ? (
              // I-6: the real text laid out underneath, transparent, so the
              // bubble already has its final size; the scramble settles over it.
              <View style={styles.revealBox}>
                <Text style={[styles.messageText, { color, opacity: 0 }]}>
                  {renderTextWithMentionsAndLinks(content, color)}
                </Text>
                <DecryptRevealText text={content} style={[styles.messageText, { color }]} />
              </View>
            ) : (
              <Text style={[styles.messageText, { color }]}>
                {renderTextWithMentionsAndLinks(content, color)}
              </Text>
            )}
          </PrivacyShield>
        ) : null}
        {/* Open Graph card under the text. Decrypted upstream; opens
            via the same onLinkPress handler as an inline link. */}
        {linkPreview ? <LinkPreviewCard preview={linkPreview} onPress={onLinkPress} /> : null}
      </>
    );
  };

  const renderUserBubble = () => {
    if (message.content_type === "AUDIO") {
      // Voice memo blob freed/GC'd — attachment row gone → graceful placeholder.
      const voiceAttachment = ((message as any).attachments || [])[0];
      if (!voiceAttachment) {
        const mine = message.sender_id === currentUserId;
        return (
          <View style={{ flexDirection: "column", alignItems: mine ? "flex-end" : "flex-start" }}>
            <UnavailableMedia type="AUDIO" />
          </View>
        );
      }
      return (
        <View style={{ flexDirection: "column", alignItems: "flex-end" }}>
          <View style={styles.userBubble}>
            {/* Reply Preview integrated above voice memo */}
            {replyQuote && (
              <View
                style={{
                  backgroundColor: "rgba(0, 0, 0, 0.2)",
                  borderTopLeftRadius: 20,
                  borderTopRightRadius: 20,
                  paddingVertical: 8,
                  paddingHorizontal: 12,
                  marginBottom: -2,
                }}
              >
                <ReplyPreview
                  quote={replyQuote}
                  senderName={replySenderName}
                  onPress={() => onReplyPress?.(replyQuote.messageId)}
                  compact
                  isFromUser
                />
              </View>
            )}
            <VoiceMemoBubble
              message={message}
              isFromUser={true}
              conversationId={message.conversation_id}
              userId={currentUserId || message.sender_id}
              onLongPress={handleLongPress}
              statusIndicator={renderStatusIndicator(12, "#fff", true)}
              hasReplyPreview={!!replyQuote}
            />
          </View>
        </View>
      );
    }

    if (["IMAGE", "VIDEO", "FILE"].includes(message.content_type)) {
      const attachments = (message as any).attachments || [];
      const attachment = attachments[0];
      // Blob freed ("Free up space") or GC'd: the attachment row is gone but
      // content_type persists. Show a graceful per-type "no longer available"
      // placeholder instead of the raw "📷 Image" caption fallback (the bug
      // where freed sent media rendered as a broken-looking "📷 Image").
      if (!attachment) {
        const mine = message.sender_id === currentUserId;
        return (
          <View style={{ flexDirection: "column", alignItems: mine ? "flex-end" : "flex-start" }}>
            <UnavailableMedia type={message.content_type as "IMAGE" | "VIDEO" | "FILE"} />
          </View>
        );
      }
      if (attachment) {
        const messageContent = (message as any).decrypted_content || message.encrypted_content;
        const defaultPlaceholders = ["📷 Image", "🎤 Voice memo", "📹 Video", "[File:", "📎"];
        const hasCaption =
          messageContent &&
          !defaultPlaceholders.some(placeholder => messageContent.includes(placeholder));

        // Handle FILE type separately with DocumentBubble
        if (message.content_type === "FILE" || attachment.attachment_type === "FILE") {
          return (
            <View style={{ flexDirection: "column", alignItems: "flex-end" }}>
              <View style={styles.userBubble}>
                <DocumentBubble
                  attachment={attachment}
                  isFromUser={true}
                  conversationId={message.conversation_id}
                  userId={currentUserId || message.sender_id}
                  onLongPress={handleLongPress}
                  // With a caption the block below carries the time and the
                  // tick; on the card as well they would appear twice.
                  statusIndicator={!hasCaption && renderStatusIndicator(12, "#fff", true)}
                  hasCaption={hasCaption}
                />
                {hasCaption && (
                  // The same joined block an image caption uses — squared top,
                  // rounded bottom — so a document with a caption is one bubble
                  // rather than a card with a second message under it.
                  <View
                    style={{
                      // The card's width, not the caption's. Left to size
                      // itself, a long note would make the bubble wider than
                      // the same document without one.
                      width: DOCUMENT_CARD_WIDTH,
                      maxWidth: "100%",
                      // The card's own blue, not the image caption's dark scrim.
                      // That scrim exists to keep text readable over a PHOTO;
                      // over a flat colour it only darkens the lower half and
                      // turns the join into a visible seam.
                      backgroundColor: DOCUMENT_CARD_SENT_BG,
                      borderBottomLeftRadius: 18,
                      borderBottomRightRadius: 18,
                      paddingVertical: 8,
                      paddingHorizontal: 12,
                      marginBottom: 4,
                    }}
                  >
                    <View style={styles.messageContentWrapper}>
                      {renderParsedText(messageContent, "#FFFFFF")}
                      <View style={styles.inlineStatusContainer}>
                        {editLabel && (
                          <Text
                            style={[
                              styles.inlineMessageTime,
                              { color: "rgba(255,255,255,0.5)", fontStyle: "italic" },
                            ]}
                          >
                            {editLabel}
                          </Text>
                        )}
                        <Text
                          style={[styles.inlineMessageTime, { color: "rgba(255,255,255,0.7)" }]}
                        >
                          {clockTimeOf(message.sent_at)}
                        </Text>
                        {renderStatusIndicator(12, "#fff")}
                      </View>
                    </View>
                  </View>
                )}
              </View>
            </View>
          );
        }

        // Several images are ONE send, so they render as one collage bubble
        // rather than a stack — five photos used to take five screens of scroll
        // between the message before and the message after, which reads as five
        // separate sends.
        const mediaAttachments = attachments.filter(
          (att: any) => att.attachment_type === "IMAGE" || att.attachment_type === "VIDEO",
        );

        // A VIDEO keeps the stack: the collage viewer plays images, and the
        // video player lives in AttachmentBubble. Sending a video alongside
        // photos is rare and rendering it in an image viewer would be a black
        // frame, so the group falls back rather than half-working.
        const allImages = mediaAttachments.every((att: any) => att.attachment_type === "IMAGE");

        if (mediaAttachments.length > 1 && !allImages) {
          return (
            <View style={{ flexDirection: "column", alignItems: "flex-end", gap: 4 }}>
              {mediaAttachments.map((att: any, idx: number) => (
                <View key={att.attachment_id || idx} style={styles.userBubble}>
                  <AttachmentBubble
                    attachment={{ ...att, message_id: message.message_id }}
                    isFromUser={true}
                    conversationId={message.conversation_id}
                    userId={currentUserId || message.sender_id}
                    onLongPress={handleLongPress}
                    onDelete={onDeleteAttachment}
                    statusIndicator={
                      idx === mediaAttachments.length - 1
                        ? renderStatusIndicator(14, "#fff", true)
                        : undefined
                    }
                  />
                </View>
              ))}
            </View>
          );
        }

        if (mediaAttachments.length > 1) {
          return (
            <View style={{ flexDirection: "column", alignItems: "flex-end" }}>
              <View style={styles.userBubble}>
                <AttachmentGrid
                  attachments={mediaAttachments.map((att: any) => ({
                    ...att,
                    message_id: message.message_id,
                  }))}
                  isFromUser={true}
                  conversationId={message.conversation_id}
                  userId={currentUserId || message.sender_id}
                  onLongPress={handleLongPress}
                  onDelete={onDeleteAttachment}
                  // Exactly what a single image does: the tick sits on the
                  // media ONLY when there is no caption. With one, the caption
                  // block below carries the time and the tick, and putting them
                  // in both places is why the collage showed 17:25 twice.
                  statusIndicator={
                    !hasCaption && isFromUser && renderStatusIndicator(14, "#fff", true)
                  }
                  hasCaption={hasCaption}
                />
                {hasCaption && (
                  // Joined to the collage, not a bubble of its own. A separate
                  // bubble reads as a second message; this is the same block
                  // the single-image branch renders — squared top, rounded
                  // bottom, so the two halves are one bubble.
                  <View
                    style={{
                      backgroundColor: "rgba(0, 0, 0, 0.2)",
                      borderBottomLeftRadius: 18,
                      borderBottomRightRadius: 18,
                      paddingVertical: 8,
                      paddingHorizontal: 12,
                      maxWidth: MAX_IMAGE_WIDTH,
                    }}
                  >
                    <View style={styles.messageContentWrapper}>
                      {renderParsedText(messageContent, "#FFFFFF")}
                      {isFromUser && (
                        <View style={styles.inlineStatusContainer}>
                          {editLabel && (
                            <Text
                              style={[
                                styles.inlineMessageTime,
                                { color: "rgba(255,255,255,0.5)", fontStyle: "italic" },
                              ]}
                            >
                              {editLabel}
                            </Text>
                          )}
                          <Text
                            style={[styles.inlineMessageTime, { color: "rgba(255,255,255,0.7)" }]}
                          >
                            {clockTimeOf(message.sent_at)}
                          </Text>
                          {renderStatusIndicator(12, "#fff")}
                        </View>
                      )}
                    </View>
                  </View>
                )}
              </View>
            </View>
          );
        }

        // Single media attachment - use original AttachmentBubble
        return (
          <View style={{ flexDirection: "column", alignItems: "flex-end" }}>
            <View style={styles.userBubble}>
              {/* Reply Preview integrated above attachment */}
              {replyQuote && (
                <View
                  style={{
                    backgroundColor: "rgba(0, 0, 0, 0.2)",
                    borderTopLeftRadius: 18,
                    borderTopRightRadius: 18,
                    paddingVertical: 8,
                    paddingHorizontal: 12,
                    marginBottom: -2,
                  }}
                >
                  <ReplyPreview
                    quote={replyQuote}
                    senderName={replySenderName}
                    onPress={() => onReplyPress?.(replyQuote.messageId)}
                    compact
                    isFromUser
                  />
                </View>
              )}
              <AttachmentBubble
                attachment={{ ...attachment, message_id: message.message_id }}
                isFromUser={true}
                conversationId={message.conversation_id}
                userId={currentUserId || message.sender_id}
                onLongPress={handleLongPress}
                onDelete={onDeleteAttachment}
                statusIndicator={
                  !hasCaption && isFromUser && renderStatusIndicator(14, "#fff", true)
                }
                hasReplyPreview={!!replyQuote}
                hasCaption={hasCaption}
              />
              {hasCaption && (
                <View
                  style={{
                    backgroundColor: "rgba(0, 0, 0, 0.2)",
                    borderBottomLeftRadius: 18,
                    borderBottomRightRadius: 18,
                    paddingVertical: 8,
                    paddingHorizontal: 12,
                    maxWidth: MAX_IMAGE_WIDTH,
                  }}
                >
                  <View style={styles.messageContentWrapper}>
                    {renderParsedText(messageContent, "#FFFFFF")}
                    {isFromUser && (
                      <View style={styles.inlineStatusContainer}>
                        {editLabel && (
                          <Text
                            style={[
                              styles.inlineMessageTime,
                              { color: "rgba(255,255,255,0.5)", fontStyle: "italic" },
                            ]}
                          >
                            {editLabel}
                          </Text>
                        )}
                        <Text
                          style={[styles.inlineMessageTime, { color: "rgba(255,255,255,0.7)" }]}
                        >
                          {clockTimeOf(message.sent_at)}
                        </Text>
                        {renderStatusIndicator(12, "#fff")}
                      </View>
                    )}
                  </View>
                </View>
              )}
            </View>
          </View>
        );
      }
    }

    return (
      <View style={styles.userBubble}>
        <View
          style={[
            styles.messageBubble,
            styles.userBubbleInner,
            replyQuote && { minWidth: 180 }, // Ensure enough width for reply preview
          ]}
        >
          {/* Reply Preview */}
          {replyQuote && (
            <ReplyPreview
              quote={replyQuote}
              senderName={replySenderName}
              onPress={() => onReplyPress?.(replyQuote.messageId)}
              compact
              isFromUser
            />
          )}
          <View style={styles.messageContentWrapper}>
            {renderParsedText(
              (message as any).decrypted_content || message.encrypted_content,
              "#FFFFFF",
            )}
            {isFromUser && (
              <View style={styles.inlineStatusContainer}>
                {editLabel && (
                  <Text
                    style={[
                      styles.inlineMessageTime,
                      { color: "rgba(255,255,255,0.5)", fontStyle: "italic" },
                    ]}
                  >
                    {editLabel}
                  </Text>
                )}
                <Text style={[styles.inlineMessageTime, { color: "rgba(255,255,255,0.7)" }]}>
                  {clockTimeOf(message.sent_at)}
                </Text>
                {renderStatusIndicator(12, "#fff")}
              </View>
            )}
          </View>
        </View>
      </View>
    );
  };

  const renderOtherBubble = () => {
    if (message.content_type === "AUDIO") {
      // Voice memo blob freed/GC'd — attachment row gone → graceful placeholder.
      const voiceAttachment = ((message as any).attachments || [])[0];
      if (!voiceAttachment) {
        const mine = message.sender_id === currentUserId;
        return (
          <View style={{ flexDirection: "column", alignItems: mine ? "flex-end" : "flex-start" }}>
            <UnavailableMedia type="AUDIO" />
          </View>
        );
      }
      return (
        <View style={{ flexDirection: "column" }}>
          <View style={styles.otherBubble}>
            {/* Reply Preview integrated above voice memo */}
            {replyQuote && (
              <ReceivedBubbleSurface
                style={{
                  borderTopLeftRadius: 20,
                  borderTopRightRadius: 20,
                  paddingVertical: 8,
                  paddingHorizontal: 12,
                  marginBottom: -4,
                }}
              >
                <ReplyPreview
                  quote={replyQuote}
                  senderName={replySenderName}
                  onPress={() => onReplyPress?.(replyQuote.messageId)}
                  compact
                />
              </ReceivedBubbleSurface>
            )}
            <VoiceMemoBubble
              message={message}
              isFromUser={false}
              conversationId={message.conversation_id}
              userId={currentUserId || message.sender_id}
              onLongPress={handleLongPress}
              statusIndicator={renderStatusIndicator(12, theme.colors.text, true)}
              hasReplyPreview={!!replyQuote}
            />
          </View>
        </View>
      );
    }

    if (["IMAGE", "VIDEO", "FILE"].includes(message.content_type)) {
      const attachments = (message as any).attachments || [];
      const attachment = attachments[0];
      // Blob freed ("Free up space") or GC'd: the attachment row is gone but
      // content_type persists. Show a graceful per-type "no longer available"
      // placeholder instead of the raw "📷 Image" caption fallback (the bug
      // where freed sent media rendered as a broken-looking "📷 Image").
      if (!attachment) {
        const mine = message.sender_id === currentUserId;
        return (
          <View style={{ flexDirection: "column", alignItems: mine ? "flex-end" : "flex-start" }}>
            <UnavailableMedia type={message.content_type as "IMAGE" | "VIDEO" | "FILE"} />
          </View>
        );
      }
      if (attachment) {
        const messageContent = (message as any).decrypted_content || message.encrypted_content;
        const defaultPlaceholders = ["📷 Image", "🎤 Voice memo", "📹 Video", "[File:", "📎"];
        const hasCaption =
          messageContent &&
          !defaultPlaceholders.some(placeholder => messageContent.includes(placeholder));

        // Handle FILE type separately with DocumentBubble
        if (message.content_type === "FILE" || attachment.attachment_type === "FILE") {
          return (
            <View style={{ flexDirection: "column" }}>
              <View style={styles.otherBubble}>
                <DocumentBubble
                  attachment={attachment}
                  isFromUser={false}
                  conversationId={message.conversation_id}
                  userId={currentUserId || message.sender_id}
                  onLongPress={handleLongPress}
                  statusIndicator={
                    !hasCaption && renderStatusIndicator(12, theme.colors.text, true)
                  }
                  hasCaption={hasCaption}
                />
                {hasCaption && (
                  <ReceivedBubbleSurface
                    style={{
                      // Matches the card above — see the sent branch.
                      width: DOCUMENT_CARD_WIDTH,
                      maxWidth: "100%",
                      borderBottomLeftRadius: 18,
                      borderBottomRightRadius: 18,
                      paddingVertical: 8,
                      paddingHorizontal: 12,
                      marginBottom: 4,
                    }}
                  >
                    <View style={styles.messageContentWrapper}>
                      {renderParsedText(messageContent, theme.colors.text)}
                      <View style={styles.inlineStatusContainer}>
                        {editLabel && (
                          <Text
                            style={[
                              styles.inlineMessageTime,
                              { color: "rgba(255, 255, 255, 0.4)", fontStyle: "italic" },
                            ]}
                          >
                            {editLabel}
                          </Text>
                        )}
                        <Text
                          style={[styles.inlineMessageTime, { color: "rgba(255, 255, 255, 0.6)" }]}
                        >
                          {clockTimeOf(message.sent_at)}
                        </Text>
                      </View>
                    </View>
                  </ReceivedBubbleSurface>
                )}
              </View>
            </View>
          );
        }

        // One collage bubble, as on the sender side.
        const mediaAttachments = attachments.filter(
          (att: any) => att.attachment_type === "IMAGE" || att.attachment_type === "VIDEO",
        );

        // Same video fallback as the sender side.
        const allImages = mediaAttachments.every((att: any) => att.attachment_type === "IMAGE");

        if (mediaAttachments.length > 1 && !allImages) {
          return (
            <View style={{ flexDirection: "column", gap: 4 }}>
              {mediaAttachments.map((att: any, idx: number) => (
                <View key={att.attachment_id || idx} style={styles.otherBubble}>
                  <AttachmentBubble
                    attachment={{ ...att, message_id: message.message_id }}
                    isFromUser={false}
                    conversationId={message.conversation_id}
                    userId={currentUserId || message.sender_id}
                    onLongPress={handleLongPress}
                    onDelete={onDeleteAttachment}
                  />
                </View>
              ))}
            </View>
          );
        }

        if (mediaAttachments.length > 1) {
          return (
            <View style={{ flexDirection: "column" }}>
              <View style={styles.otherBubble}>
                <AttachmentGrid
                  attachments={mediaAttachments.map((att: any) => ({
                    ...att,
                    message_id: message.message_id,
                  }))}
                  isFromUser={false}
                  conversationId={message.conversation_id}
                  userId={currentUserId || message.sender_id}
                  onLongPress={handleLongPress}
                  onDelete={onDeleteAttachment}
                  // Same rule as a single image: the time overlays the media
                  // only when there is no caption to carry it.
                  statusIndicator={!hasCaption && renderStatusIndicator(14, "#fff", true)}
                  hasCaption={hasCaption}
                />
                {hasCaption && (
                  // Joined to the collage — squared top, rounded bottom — so it
                  // reads as one bubble rather than a second message.
                  <ReceivedBubbleSurface
                    style={{
                      borderBottomLeftRadius: 18,
                      borderBottomRightRadius: 18,
                      paddingVertical: 8,
                      paddingHorizontal: 12,
                      maxWidth: MAX_IMAGE_WIDTH,
                    }}
                  >
                    <View style={styles.messageContentWrapper}>
                      {renderParsedText(messageContent, theme.colors.text)}
                      <View style={styles.inlineStatusContainer}>
                        {editLabel && (
                          <Text
                            style={[
                              styles.inlineMessageTime,
                              { color: "rgba(255, 255, 255, 0.4)", fontStyle: "italic" },
                            ]}
                          >
                            {editLabel}
                          </Text>
                        )}
                        <Text
                          style={[styles.inlineMessageTime, { color: "rgba(255, 255, 255, 0.6)" }]}
                        >
                          {clockTimeOf(message.sent_at)}
                        </Text>
                      </View>
                    </View>
                  </ReceivedBubbleSurface>
                )}
              </View>
            </View>
          );
        }

        // Single media attachment - use original AttachmentBubble
        return (
          <View style={{ flexDirection: "column" }}>
            <View style={styles.otherBubble}>
              {/* Reply Preview integrated above attachment */}
              {replyQuote && (
                <ReceivedBubbleSurface
                  style={{
                    borderTopLeftRadius: 18,
                    borderTopRightRadius: 18,
                    paddingVertical: 8,
                    paddingHorizontal: 12,
                    marginBottom: -2,
                  }}
                >
                  <ReplyPreview
                    quote={replyQuote}
                    senderName={replySenderName}
                    onPress={() => onReplyPress?.(replyQuote.messageId)}
                    compact
                  />
                </ReceivedBubbleSurface>
              )}
              <AttachmentBubble
                attachment={{ ...attachment, message_id: message.message_id }}
                isFromUser={false}
                conversationId={message.conversation_id}
                userId={currentUserId || message.sender_id}
                onLongPress={handleLongPress}
                onDelete={onDeleteAttachment}
                statusIndicator={!hasCaption && renderStatusIndicator(14, "#fff", true)}
                hasReplyPreview={!!replyQuote}
                hasCaption={hasCaption}
              />
              {hasCaption && (
                <ReceivedBubbleSurface
                  style={{
                    borderBottomLeftRadius: 18,
                    borderBottomRightRadius: 18,
                    paddingVertical: 8,
                    paddingHorizontal: 12,
                    maxWidth: MAX_IMAGE_WIDTH,
                  }}
                >
                  <View style={styles.messageContentWrapper}>
                    {renderParsedText(messageContent, theme.colors.text)}
                    <View style={styles.inlineStatusContainer}>
                      {editLabel && (
                        <Text
                          style={[
                            styles.inlineMessageTime,
                            {
                              color: "rgba(255, 255, 255, 0.4)",
                              fontStyle: "italic",
                            },
                          ]}
                        >
                          {editLabel}
                        </Text>
                      )}
                      <Text
                        style={[
                          styles.inlineMessageTime,
                          {
                            color: "rgba(255, 255, 255, 0.6)",
                          },
                        ]}
                      >
                        {clockTimeOf(message.sent_at)}
                      </Text>
                    </View>
                  </View>
                </ReceivedBubbleSurface>
              )}
            </View>
          </View>
        );
      }
    }

    const content = (
      <View style={styles.messageContentWrapper}>
        {renderParsedText(
          (message as any).decrypted_content || message.encrypted_content,
          theme.colors.text,
        )}
        <View style={styles.inlineStatusContainer}>
          {editLabel && (
            <Text
              style={[
                styles.inlineMessageTime,
                {
                  color: "rgba(255, 255, 255, 0.4)",
                  fontStyle: "italic",
                },
              ]}
            >
              {editLabel}
            </Text>
          )}
          <Text
            style={[
              styles.inlineMessageTime,
              {
                color: "rgba(255, 255, 255, 0.6)",
              },
            ]}
          >
            {clockTimeOf(message.sent_at)}
          </Text>
        </View>
      </View>
    );

    // Frosted received bubble — per-platform consistent look (iOS glass / iOS<26
    // blur / Android blur) lives in ONE place: ReceivedBubbleSurface.
    return (
      <ReceivedBubbleSurface
        style={[
          styles.otherBubble,
          styles.messageBubble,
          styles.otherBubbleInner,
          { borderRadius: 18 },
          replyQuote && { minWidth: 180 }, // Ensure enough width for reply preview
        ]}
      >
        {renderSenderName()}
        {/* Reply Preview */}
        {replyQuote && (
          <ReplyPreview
            quote={replyQuote}
            senderName={replySenderName}
            onPress={() => onReplyPress?.(replyQuote.messageId)}
            compact
          />
        )}
        {content}
      </ReceivedBubbleSurface>
    );
  };

  return (
    <Animated.View entering={enteringAnimation as any}>
      <Animated.View
        style={[
          styles.messageContainer,
          isFromUser ? styles.userMessageContainer : styles.otherMessageContainer,
          isNextFromDifferentUser && { marginBottom: 30 },
          // Add padding for checkbox when in selection mode (only for messages user can delete)
          isSelectionMode &&
            canDelete &&
            (isFromUser ? styles.selectionModeContainerUser : styles.selectionModeContainer),
          deleteAnimatedStyle as any,
        ]}
      >
        {/* Selection checkbox - shown for messages user can delete */}
        {isSelectionMode && canDelete && (
          <PressablePrimitive
            style={[
              styles.selectionCheckbox,
              isFromUser ? styles.selectionCheckboxUser : styles.selectionCheckboxOther,
              { transform: [{ translateY: -14 }] },
            ]}
            onPress={handlePress}
            feedback="opacity"
            haptic="selection"
            accessibilityRole="checkbox"
            accessibilityState={{ checked: isSelected }}
          >
            <IconSymbol
              name={isSelected ? "checkmark.circle.fill" : "circle"}
              size={24}
              color={isSelected ? "#00CED1" : "rgba(255, 255, 255, 0.4)"}
            />
          </PressablePrimitive>
        )}

        <Animated.View style={[styles.messageWrapper, deleteContentAnimatedStyle as any]}>
          <Pressable
            onPress={handlePress}
            onLongPress={handleLongPress}
            delayLongPress={300}
            style={isFromUser ? styles.userMessageContent : styles.otherMessageContent}
          >
            {!isFromUser && showAvatar && (
              <View style={styles.messageAvatarContainer}>
                {isFirstInSequence ? (
                  <Pressable onPress={() => onAvatarPress?.(message.sender_id)}>
                    <PrivacyShield kind="avatar" clipChildren>
                      <UserAvatar
                        displayName={knownPeerName(senderUser) ?? undefined}
                        avatarUrl={senderUser?.profile_picture_url}
                        size="small"
                        userId={senderUser?.user_id}
                        encryptionKey={senderAvatarInfo.encryptionKey}
                        isUserAvatar={senderAvatarInfo.isCustom}
                      />
                    </PrivacyShield>
                  </Pressable>
                ) : (
                  <View style={{ width: 32 }} />
                )}
              </View>
            )}

            {isFromUser ? renderUserBubble() : renderOtherBubble()}
            {/* Pinned-message jump: the pushpin pops in the center. (A mention jump
                glows the @chip instead — see renderParsedText.) */}
            {jumpIndicatorKind === "pin" && (
              <Animated.View
                pointerEvents="none"
                style={[
                  styles.jumpPin,
                  // Other-user rows have a ~40px avatar/spacer on the left; shift the
                  // overlay past it so the pin centers on the BUBBLE, not the row.
                  !isFromUser && showAvatar ? styles.jumpPinAvatarOffset : null,
                  jumpPinStyle,
                ]}
              >
                <IconSymbol name="pin.fill" size={34} color={theme.colors.error} />
              </Animated.View>
            )}
          </Pressable>

          {isFromUser &&
            ((message as any).receiptStatus === "FAILED" ||
              (message as any).receiptStatus === "PARKED" ||
              (message as any).receiptStatus === "SUSPENDED") &&
            (message as DecryptedMessage).failure_note && (
              <Text style={styles.failureNote}>{(message as DecryptedMessage).failure_note}</Text>
            )}

          {/* What became of this device's own edit, by name: a parked
              one is sent again, a refused one put the server's text back. */}
          {isFromUser && (message as DecryptedMessage).edit_note && (
            <Text style={styles.failureNote}>{(message as DecryptedMessage).edit_note}</Text>
          )}

          {/* Two facts, two actions: a parked message was never
              refused and is tried again now; a refused text is sent again as a new
              message. Only a message that offers one carries it. */}
          {isFromUser && (message as DecryptedMessage).send_action === "send-now" && (
            <PressablePrimitive
              onPress={onSendNow}
              feedback="opacity"
              haptic="light"
              accessibilityRole="button"
              accessibilityLabel="Send now"
              hitSlop={8}
            >
              <Text style={styles.failureAction}>Send now</Text>
            </PressablePrimitive>
          )}
          {isFromUser && (message as DecryptedMessage).send_action === "send-again" && (
            <PressablePrimitive
              onPress={() => onSendAgain?.(message)}
              feedback="opacity"
              haptic="light"
              accessibilityRole="button"
              accessibilityLabel="Send again"
              hitSlop={8}
            >
              <Text style={styles.failureAction}>Send again</Text>
            </PressablePrimitive>
          )}

          {(message as any).reactions && (
            <View
              style={[
                styles.reactionsWrapper,
                isFromUser
                  ? styles.userReactionsWrapper
                  : [styles.otherReactionsWrapper, !isFromUser && showAvatar && { marginLeft: 40 }],
              ]}
            >
              <MessageReactions
                reactions={(message as any).reactions}
                reactionUsers={(message as any).reactionUsers}
                onReactionPress={(emoji, isSelected) =>
                  onReactionPress?.(message, emoji, isSelected)
                }
                onAvatarPress={onAvatarPress}
                currentUserId={currentUserId || ""}
                isUserMessage={isFromUser}
                isHighlighted={reactionHighlight}
                isGroupChat={isGroupChat}
              />
            </View>
          )}
        </Animated.View>
        {/* Built once opened, kept for its closing fade (every bubble built its
            closed "Seen by" modal on every render, ~0.5 s of a profiled open). */}
        {(showReceiptsModal || receiptsOpenedRef.current) && renderReceiptsModal()}
      </Animated.View>
    </Animated.View>
  );
}

// React.memo with default shallow compare. Defense-in-depth for the chat list:
// even with stable handler refs + stable renderItem in ChatScreen, a parent
// state change (typing, keyboard, scroll, new message) still walks the
// FlatList children. Memo blocks re-render of rows whose props (message,
// senderUser, replyQuote, participants, handler refs) didn't actually
// change — verified against the v11 render-thrash audit hot path.
export const MessageBubble = React.memo(MessageBubbleInner);

const modalStyles = StyleSheet.create({
  modalOverlay: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
  },
  modalContainer: {
    width: "85%",
    maxWidth: 340,
    alignItems: "center",
  },
  modalBlur: {
    width: "100%",
    borderRadius: 24,
    overflow: "hidden",
  },
  modalContent: {
    padding: 24,
    maxHeight: 400,
  },
  modalHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: 20,
    paddingBottom: 15,
    borderBottomWidth: 1,
    borderBottomColor: "rgba(255, 255, 255, 0.1)",
  },
  modalTitle: {
    fontSize: 18,
    fontWeight: "700",
  },
  modalCountCircle: {
    width: 28,
    height: 28,
    borderRadius: 14,
    borderWidth: 1,
    justifyContent: "center",
    alignItems: "center",
  },
  modalCountText: {
    fontSize: 13,
    fontWeight: "800",
  },
  userList: {
    paddingVertical: 8,
  },
  userItem: {
    flexDirection: "row",
    alignItems: "center",
    marginBottom: 16,
    gap: 12,
  },
  userInfo: {
    flex: 1,
    justifyContent: "center",
  },
  username: {
    fontSize: 15,
    fontWeight: "600",
  },
  reactionTime: {
    fontSize: 12,
    marginTop: 1,
  },
});
