/**
 * Message Reactions Component
 * Displays reaction pills on messages with improved design
 * Now includes user avatars
 */

import type { User } from "@/db/types";
import { useTheme } from "@/ui/theme";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import React, { useEffect, useRef, useState } from "react";
import { Text, View, FlatList, Pressable, StyleSheet, Platform } from "react-native";
import { LockAwareModal } from "@/ui/LockAwareModal";
import { styles } from "./MessageReactions.styles";
import {
  fireHaptic,
  Pressable as PressablePrimitive,
  springFor,
  timingFor,
  useReducedMotion,
} from "@/ui/motion";
import { motion } from "@/ui/theme/motion";
import { ReactionPop } from "./ReactionPop";
import { BlurView } from "expo-blur";
import { ReceivedBubbleSurface } from "@/ui/MessageBubble/ReceivedBubbleSurface";
import { ModalScrim } from "@/ui/ModalScrim";
import { UserAvatar } from "@/ui/UserAvatar";
import {
  isDeletedUser,
  DELETED_ACCOUNT_LABEL,
  peerDisplayName,
  knownPeerName,
} from "@/shared/formatters/userDisplay";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withSpring,
  withTiming,
  runOnJS,
  interpolate,
  Extrapolate,
  withSequence,
} from "react-native-reanimated";
import { resolveUserAvatarInfo } from "@/shared/avatarContext";

interface GroupedReactionUser {
  user_id: string;
  created_at: string;
}

interface ReactionData {
  emoji: string;
  count: number;
  hasReacted: boolean;
  users: string[]; // User IDs
  detailedUsers?: GroupedReactionUser[];
}

interface MessageReactionsProps {
  reactions: ReactionData[]; // Array of reactions
  onReactionPress: (emoji: string, isSelected: boolean) => void;
  onAvatarPress?: (userId: string) => void;
  currentUserId: string;
  isUserMessage: boolean;
  isHighlighted?: boolean;
  // DM-vs-Group gating: in DMs there are only 2 participants so the "who
  // reacted" popup + per-reactor avatar inside the pill carry no information
  // (mirror of the Seen-by modal gating in MessageBubble). Default false so
  // any caller that forgets to pass it gets the conservative DM behavior.
  isGroupChat?: boolean;
  // Reactor user rows keyed by user_id. Bundled atomically by the enriched
  // read in MessageRepository.listByConversationEnriched and threaded
  // through useMessages → useChatFlow → MessageBubble. Lets every reactor
  // avatar render on the first commit with no async SQL fetch — eliminates
  // the "?" placeholder flash that an async lookup created on first-add.
  reactionUsers?: Record<string, User>;
}

const hasGlassSupport = isLiquidGlassAvailable();
const MAX_VISIBLE_REACTIONS = 6; // Show first 6 reactions, then "+X more"

// Stable empty fallback so the `reactionUsers ?? EMPTY` deref below never
// allocates a fresh object on every render (would defeat React.memo on
// downstream consumers and break ref-equality optimizations).
const EMPTY_REACTOR_USERS: Record<string, User> = Object.freeze({}) as Record<string, User>;

export function MessageReactions({
  reactions,
  onReactionPress,
  onAvatarPress,
  isUserMessage,
  isHighlighted = false,
  isGroupChat = false,
  reactionUsers,
}: MessageReactionsProps) {
  const { theme } = useTheme();
  const reactorUsers = reactionUsers ?? EMPTY_REACTOR_USERS;
  const [selectedReaction, setSelectedReaction] = useState<ReactionData | null>(null);
  const reduced = useReducedMotion();
  // I-2: false on the first render (opening a chat), so only a pill that mounts
  // later — a new emoji — pops (ReactionPop).
  const renderedBefore = useRef(false);
  const live = renderedBefore.current;
  useEffect(() => {
    renderedBefore.current = true;
  }, []);

  const highlightScale = useSharedValue(1);
  const highlightOpacity = useSharedValue(0);

  const emojiScale = useSharedValue(1);
  const ringScale = useSharedValue(1);
  const ringOpacity = useSharedValue(0);
  const shakeX = useSharedValue(0);

  useEffect(() => {
    if (isHighlighted) {
      // Calm "landed here" cue: a soft glow flash + a gentle emoji swell + a
      // slow expanding ring. NO shake, no big pop (that read as jittery). The
      // jump's haptic is fired once by useChatMessageJump, so none here.
      // Under reduced motion only the glow's fade is left: no swell, no ring.
      highlightOpacity.value = withSequence(
        withTiming(1, timingFor(reduced, motion.duration.fast)),
        withTiming(0, timingFor(reduced, motion.duration.slow * 2)),
      );
      shakeX.value = 0;
      if (reduced) return;
      highlightScale.value = withSequence(
        withTiming(1.05, timingFor(false, motion.duration.normal)),
        withSpring(1, springFor(motion.spring.smooth)),
      );
      emojiScale.value = withSequence(
        withTiming(1.14, timingFor(false, motion.duration.normal)),
        withSpring(1, springFor(motion.spring.smooth)),
      );

      // Slow, soft expanding ring.
      ringScale.value = 1;
      ringOpacity.value = 0.35;
      ringScale.value = withTiming(1.7, timingFor(false, motion.duration.slow * 2));
      ringOpacity.value = withTiming(0, timingFor(false, motion.duration.slow * 2));
    }
  }, [
    isHighlighted,
    reduced,
    highlightOpacity,
    highlightScale,
    emojiScale,
    ringScale,
    ringOpacity,
    shakeX,
  ]);

  const animatedHighlightStyle = useAnimatedStyle(() => ({
    backgroundColor: "transparent",
    opacity: highlightOpacity.value,
    ...StyleSheet.absoluteFill,
    borderRadius: 18,
  }));

  const animatedRingStyle = useAnimatedStyle(() => ({
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    borderRadius: 18,
    borderWidth: 1.5,
    borderColor: "rgba(255, 255, 255, 0.3)", // Subtle ring
    opacity: ringOpacity.value,
    transform: [{ scale: ringScale.value }],
  }));

  const animatedEmojiStyle = useAnimatedStyle(() => ({
    transform: [{ scale: emojiScale.value }, { translateX: shakeX.value }],
  }));

  const animatedPillStyle = useAnimatedStyle(() => ({
    transform: [{ scale: highlightScale.value }],
  }));

  // Animation values for swipe-to-close
  const translateY = useSharedValue(0);
  const opacity = useSharedValue(1);

  // Reset animations when modal opens
  useEffect(() => {
    if (selectedReaction) {
      translateY.value = 0;
      opacity.value = 1;
    }
  }, [selectedReaction]);

  const handleClose = () => {
    setSelectedReaction(null);
  };

  // Long-press a reaction pill (group chats) → open the "who reacted" list.
  // Light haptic to confirm the press registered, matching the rest of the app.
  const openReactionDetails = (reaction: ReactionData) => {
    fireHaptic("light");
    setSelectedReaction(reaction);
  };

  const panGesture = Gesture.Pan()
    .onUpdate(event => {
      translateY.value = event.translationY;
      opacity.value = interpolate(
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
          runOnJS(handleClose)();
        });
        opacity.value = withTiming(0, { duration: motion.duration.normal });
      } else {
        translateY.value = withSpring(0, motion.spring.settle);
        opacity.value = withSpring(1, motion.spring.settle);
      }
    });

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: translateY.value }],
    opacity: opacity.value,
  }));

  // The canonical column is the only place the key lives.
  const getUserAvatarInfo = (
    user: User | undefined,
  ): { encryptionKey?: string; isCustomAvatar: boolean } => {
    const info = resolveUserAvatarInfo(user);
    return { encryptionKey: info.encryptionKey, isCustomAvatar: info.isCustom };
  };

  if (reactions.length === 0) {
    return null;
  }

  // Convert reactions array to sorted array
  const sortedReactions = [...reactions].sort((a, b) => {
    if (a.hasReacted && !b.hasReacted) return -1;
    if (!a.hasReacted && b.hasReacted) return 1;
    return b.count - a.count;
  });

  const visibleReactions = sortedReactions.slice(0, MAX_VISIBLE_REACTIONS);
  const remainingCount = sortedReactions.length - MAX_VISIBLE_REACTIONS;

  const renderReactionPill = (reaction: ReactionData) => {
    const isActive = reaction.hasReacted;
    const count = reaction.count;
    // Show avatars when 3 or fewer reactors — in both DM and groups (a user
    // preference). The long-press popup stays group-only since
    // its "who reacted" list is redundant in a 2-person DM.
    const showAvatars = reaction.users && reaction.users.length > 0 && count <= 3;
    // Show count badge only if there are 4 or more users
    const showBadge = count >= 4;

    const pillContent = (
      <View style={styles.pillContent}>
        {isHighlighted && (
          <>
            <Animated.View style={animatedHighlightStyle} pointerEvents="none" />
            <Animated.View style={animatedRingStyle} pointerEvents="none" />
          </>
        )}
        <View style={styles.reactionInner}>
          {/* Show count badge on the left if more than 1 user */}
          {showBadge && (
            <View
              style={[
                styles.countCircle,
                {
                  backgroundColor: "transparent",
                  borderColor: isActive ? theme.colors.primary : "rgba(255, 255, 255, 0.8)",
                },
              ]}
            >
              <Text
                style={[
                  styles.countCircleText,
                  {
                    color: isActive ? theme.colors.primary : "#FFFFFF",
                  },
                ]}
              >
                {reaction.count}
              </Text>
            </View>
          )}

          {/* Show user avatars (max 3) if available */}
          {showAvatars && (
            <View style={styles.avatarRow}>
              {reaction.users!.slice(0, 3).map((userId, idx) => {
                const user = reactorUsers[userId];
                const { encryptionKey, isCustomAvatar } = getUserAvatarInfo(user);
                return (
                  <View
                    key={userId}
                    style={[styles.miniAvatar, idx > 0 && styles.miniAvatarOverlap]}
                  >
                    <UserAvatar
                      displayName={knownPeerName(user) ?? undefined}
                      avatarUrl={user?.profile_picture_url}
                      userId={userId}
                      size={24}
                      encryptionKey={encryptionKey}
                      isUserAvatar={isCustomAvatar}
                    />
                  </View>
                );
              })}
            </View>
          )}
          <Animated.Text style={[styles.emoji, isHighlighted && animatedEmojiStyle]}>
            {reaction.emoji}
          </Animated.Text>
        </View>
      </View>
    );

    const pillStyle = [styles.reactionPill, isActive && styles.reactionPillActive];

    // Same SOLID surface as the received bubbles (ReceivedBubbleSurface) on every
    // platform, so pills sit on the same material as messages. `active` lightens
    // the fill for the user's own reaction (replaces the old glass "clear" state).
    // Keyed by its emoji, not its place: the sort moves the own reaction first,
    // and a pill remounted by that move would lose what it showed (no pop).
    return (
      <ReactionPop
        key={reaction.emoji}
        emoji={reaction.emoji}
        count={count}
        mine={isActive}
        live={live}
      >
        <PressablePrimitive
          style={styles.pillWrapper}
          onPress={() => onReactionPress(reaction.emoji, isActive)}
          onLongPress={isGroupChat ? () => openReactionDetails(reaction) : undefined}
          delayLongPress={300}
          haptic="selection"
          accessibilityRole="button"
        >
          <ReceivedBubbleSurface style={pillStyle} active={isActive}>
            {pillContent}
          </ReceivedBubbleSurface>
        </PressablePrimitive>
      </ReactionPop>
    );
  };

  const renderReactionDetailsModal = () => {
    if (!selectedReaction) return null;

    const renderListContent = () => (
      <View
        style={[
          styles.modalContent,
          !hasGlassSupport && { backgroundColor: "rgba(30, 30, 30, 0.4)" },
          { maxHeight: 320 }, // Show roughly 4 users before scrolling
        ]}
      >
        <View style={styles.modalStats}>
          <View style={[styles.modalCountCircle, { borderColor: theme.colors.primary }]}>
            <Text style={[styles.modalCountTextLarge, { color: theme.colors.primary }]}>
              {selectedReaction.count}
            </Text>
          </View>
        </View>
        <FlatList
          data={selectedReaction.detailedUsers || []}
          keyExtractor={item => item.user_id}
          contentContainerStyle={styles.userList}
          showsVerticalScrollIndicator={false}
          renderItem={({ item }) => {
            const user = reactorUsers[item.user_id];
            return (
              <PressablePrimitive
                style={styles.userItem}
                feedback="overlay"
                onPress={() => {
                  setSelectedReaction(null);
                  onAvatarPress?.(item.user_id);
                }}
              >
                {(() => {
                  const { encryptionKey, isCustomAvatar } = getUserAvatarInfo(user);
                  return (
                    <UserAvatar
                      displayName={
                        isDeletedUser(user)
                          ? DELETED_ACCOUNT_LABEL
                          : (knownPeerName(user) ?? undefined)
                      }
                      avatarUrl={user?.profile_picture_url}
                      userId={item.user_id}
                      size="medium"
                      encryptionKey={encryptionKey}
                      isUserAvatar={isCustomAvatar}
                    />
                  );
                })()}
                <View style={styles.userInfo}>
                  <Text style={[styles.username, { color: "#FFFFFF" }]}>
                    {peerDisplayName(user)}
                  </Text>
                </View>
              </PressablePrimitive>
            );
          }}
        />
      </View>
    );

    return (
      <LockAwareModal
        visible={!!selectedReaction}
        transparent
        animationType="fade"
        onRequestClose={handleClose}
      >
        <View style={StyleSheet.absoluteFill}>
          {/* Same obscured backdrop as the long-press action menu (shared ModalScrim). */}
          <ModalScrim />
          <Pressable style={styles.modalOverlay} onPress={handleClose}>
            <GestureDetector gesture={panGesture}>
              <Animated.View style={[styles.modalContainer, animatedStyle]}>
                <View style={styles.floatingEmojiWrapper}>
                  {hasGlassSupport ? (
                    <GlassView
                      style={styles.floatingEmojiContainer}
                      glassEffectStyle="regular"
                      tintColor="dark"
                      isInteractive={false}
                    >
                      <Text style={styles.modalEmoji}>{selectedReaction.emoji}</Text>
                    </GlassView>
                  ) : (
                    <BlurView intensity={80} tint="dark" style={styles.floatingEmojiContainer}>
                      <Text style={styles.modalEmoji}>{selectedReaction.emoji}</Text>
                    </BlurView>
                  )}
                </View>

                {hasGlassSupport ? (
                  <GlassView
                    style={styles.modalBlur}
                    glassEffectStyle="regular"
                    tintColor="dark"
                    isInteractive={false}
                  >
                    {renderListContent()}
                  </GlassView>
                ) : (
                  <BlurView
                    intensity={100}
                    tint="dark"
                    style={[
                      styles.modalBlur,
                      // Android: solid dark fill so the popup is as dark as the
                      // long-press action menu (BlurView alone reads too light).
                      Platform.OS === "android" && styles.modalBlurAndroidFill,
                    ]}
                  >
                    {renderListContent()}
                  </BlurView>
                )}
              </Animated.View>
            </GestureDetector>
          </Pressable>
        </View>
      </LockAwareModal>
    );
  };

  return (
    <Animated.View
      style={[
        styles.container,
        isUserMessage ? styles.userContainer : styles.otherContainer,
        animatedPillStyle,
      ]}
    >
      {visibleReactions.map(reaction => renderReactionPill(reaction))}
      {remainingCount > 0 && (
        <PressablePrimitive
          style={styles.moreButton}
          feedback="opacity"
          onPress={() => {
            // Could show a modal with all reactions here
            // For now, just do nothing or scroll to show more
          }}
        >
          {hasGlassSupport ? (
            <GlassView
              style={styles.moreButtonGlass}
              glassEffectStyle="regular"
              tintColor="dark"
              isInteractive={false}
            >
              <Text
                style={[
                  styles.moreText,
                  {
                    color: "rgba(255, 255, 255, 0.8)",
                  },
                ]}
              >
                +{remainingCount}
              </Text>
            </GlassView>
          ) : (
            <Text
              style={[
                styles.moreText,
                {
                  color: "rgba(255, 255, 255, 0.8)",
                },
              ]}
            >
              +{remainingCount}
            </Text>
          )}
        </PressablePrimitive>
      )}
      {renderReactionDetailsModal()}
    </Animated.View>
  );
}
