/**
 * RoomSlider Component
 * A horizontal liquid glass slider showing rooms within a group chat
 * Only visible when the group has rooms
 */

import { useTheme } from "@/ui/theme";
import type { RoomWithConversation as GroupRoomWithConversation } from "@/data/repositories/ParticipantRoomRepositories";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import { BlurView } from "expo-blur";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  LayoutChangeEvent,
  NativeScrollEvent,
  NativeSyntheticEvent,
  Platform,
  Pressable,
  ScrollView,
  Text,
  View,
} from "react-native";
import { IconSymbol } from "@/ui/IconSymbol";
import Animated from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Haptics from "expo-haptics";
import { PrivacyShield } from "@/features/touchReveal";
import { styles } from "./RoomSlider.styles";

interface RoomSliderProps {
  rooms: GroupRoomWithConversation[];
  selectedRoomId?: string | null;
  onSelectRoom: (roomConversationId: string | null) => void;
  onLongPressRoom?: (room: GroupRoomWithConversation) => void;
  /** Unread count for the General channel (parent group messages) */
  generalUnreadCount?: number;
  /**
   * Unread reactions in General. Its own mark rather than added to the count:
   * the two are cleared by different cursors — `last_read_message_id` for
   * messages, `last_seen_reaction_at` for reactions — so a single number would
   * be one neither of them could fully clear. The chat list already keeps them
   * apart the same way.
   */
  generalUnreadReactionCount?: number;
}

interface ButtonLayout {
  x: number;
  width: number;
}

/** Unread sitting past one edge of the strip: how much, and where to jump. */
interface UnreadJump {
  key: string;
  count: number;
}

/**
 * Pixels of tolerance on the visibility test. Layout and scroll offsets are
 * floats and land a fraction apart at the ends of the scroll; without slack the
 * strip flags a room that is sitting fully on screen.
 */
const EDGE_SLACK = 2;

export function RoomSlider({
  rooms,
  selectedRoomId = null,
  onSelectRoom,
  onLongPressRoom,
  generalUnreadCount = 0,
  generalUnreadReactionCount = 0,
}: RoomSliderProps) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const scrollRef = useRef<ScrollView>(null);
  const hasGlassSupport = isLiquidGlassAvailable();
  const themedStyles = useMemo(() => styles(theme), [theme]);

  // Calculate top position based on safe area (header is at insets.top - 8 on Android, insets.top + 4 on iOS)
  const sliderTop = Platform.OS === "android" ? insets.top + 56 : insets.top + 60;

  // Store button layouts for scroll-into-view
  const buttonLayouts = useRef<Map<string, ButtonLayout>>(new Map());
  const scrollViewWidth = useRef(0);

  // How far the strip is scrolled, and a counter bumped whenever a measurement
  // lands. Together these invalidate `unreadOutOfView` below, which reads the
  // layout REFS — the refs alone never re-render, and the affordance has to be
  // right on the first paint, not only after the user happens to scroll.
  const [scrollX, setScrollX] = useState(0);
  const [layoutVersion, setLayoutVersion] = useState(0);

  const handleButtonLayout = useCallback((key: string, event: LayoutChangeEvent) => {
    const { x, width } = event.nativeEvent.layout;
    const previous = buttonLayouts.current.get(key);
    if (previous && previous.x === x && previous.width === width) return;
    buttonLayouts.current.set(key, { x, width });
    // Only on a real change — onLayout fires on every relayout, and bumping
    // unconditionally would re-render in a loop.
    setLayoutVersion(version => version + 1);
  }, []);

  // Also wired to onMomentumScrollEnd / onScrollEndDrag, not just onScroll:
  // throttled scroll events stop arriving before the list settles, so after a
  // fling the last onScroll can be several pixels short of the resting offset.
  // Nothing corrects it afterwards, and the strip would keep showing a jump
  // affordance for a room that is now fully on screen.
  const handleScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    setScrollX(event.nativeEvent.contentOffset.x);
  }, []);

  const scrollToButton = useCallback((key: string) => {
    const layout = buttonLayouts.current.get(key);
    if (!layout || !scrollRef.current) return;

    const { x, width } = layout;
    const viewWidth = scrollViewWidth.current;

    // Calculate scroll position to center the button
    const scrollX = Math.max(0, x - viewWidth / 2 + width / 2);

    scrollRef.current.scrollTo({ x: scrollX, animated: true });
  }, []);

  // Auto-scroll to selected room when it changes externally (e.g., from Group Info)
  useEffect(() => {
    // Small delay to ensure layouts are measured after render
    const timer = setTimeout(() => {
      if (selectedRoomId === null) {
        scrollToButton("general");
      } else {
        scrollToButton(selectedRoomId);
      }
    }, 100);

    return () => clearTimeout(timer);
  }, [selectedRoomId, scrollToButton]);

  const handleRoomPress = useCallback(
    (room: GroupRoomWithConversation) => {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      onSelectRoom(room.conversation_id);
      scrollToButton(room.room_id);
    },
    [onSelectRoom, scrollToButton],
  );

  const handleRoomLongPress = useCallback(
    (room: GroupRoomWithConversation) => {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      onLongPressRoom?.(room);
    },
    [onLongPressRoom],
  );

  const handleScrollViewLayout = useCallback((event: LayoutChangeEvent) => {
    const { width } = event.nativeEvent.layout;
    if (scrollViewWidth.current === width) return;
    scrollViewWidth.current = width;
    setLayoutVersion(version => version + 1);
  }, []);

  /**
   * Unread that the user cannot see, and which way it lies.
   *
   * The admin's `sort_order` is left alone — reordering the strip by unread
   * would fight the RoomManagement drag-to-reorder UI and destroy the positional
   * memory people build up ("Announcements is first"). Instead the strip says
   * which direction to look, which is the thing an off-screen badge cannot do.
   *
   * What decides "hidden" is the BADGE, not the button. The badge is the last
   * element in the button (emoji, then name, then badge), so it sits at
   * `x + width` — and the two edges behave differently because of that:
   *
   *   - right edge: the badge is the FIRST thing clipped, while the name is
   *     still readable. Testing the button's left edge would raise the pill far
   *     too late.
   *   - left edge: the badge is the LAST thing to go. A button scrolled a few
   *     pixels off is still showing its count, so testing the button's left
   *     edge would raise the pill far too early — the count would appear twice,
   *     once on the room and once on the pill.
   *
   * Tracking `x + width` on both sides is the single rule that gets both right.
   */
  const unreadOutOfView = useMemo<{ left: UnreadJump | null; right: UnreadJump | null }>(() => {
    const viewWidth = scrollViewWidth.current;
    if (viewWidth <= 0) return { left: null, right: null };

    const viewLeft = scrollX;
    const viewRight = scrollX + viewWidth;

    // Totals per side, plus the NEAREST button on each — the total is what the
    // pill shows, the nearest is where a tap goes.
    let leftCount = 0;
    let leftKey: string | null = null;
    let leftX = -Infinity;
    let rightCount = 0;
    let rightKey: string | null = null;
    let rightX = Infinity;

    const consider = (key: string, count: number) => {
      if (count <= 0) return;
      const layout = buttonLayouts.current.get(key);
      if (!layout) return;
      // Where the badge sits — the right end of the button. Both comparisons
      // carry EDGE_SLACK and both err toward "visible": at the extremes of the
      // scroll these two numbers are equal to within a fraction of a pixel, and
      // flagging on that noise puts the count on the pill AND on a room the
      // user can plainly see.
      const badgeEdge = layout.x + layout.width;
      if (badgeEdge <= viewLeft - EDGE_SLACK) {
        leftCount += count;
        if (layout.x > leftX) {
          leftX = layout.x;
          leftKey = key;
        }
      } else if (badgeEdge > viewRight + EDGE_SLACK) {
        rightCount += count;
        if (layout.x < rightX) {
          rightX = layout.x;
          rightKey = key;
        }
      }
    };

    // Reactions count here even though the chips show them as their own mark.
    // This pill answers "there is something unread that way", and a chip whose
    // only unread is a reaction is still unread — leaving it out would point at
    // nothing and be the same omission one level up.
    consider("general", generalUnreadCount + generalUnreadReactionCount);
    for (const room of rooms) {
      consider(room.room_id, (room.unread_count ?? 0) + (room.unread_reaction_count ?? 0));
    }

    return {
      left: leftKey ? { key: leftKey, count: leftCount } : null,
      right: rightKey ? { key: rightKey, count: rightCount } : null,
    };
    // buttonLayouts / scrollViewWidth are refs; layoutVersion is what makes a
    // new measurement recompute this.
  }, [rooms, generalUnreadCount, generalUnreadReactionCount, scrollX, layoutVersion]);

  const renderUnreadJump = (side: "left" | "right") => {
    const target = unreadOutOfView[side];
    if (!target) return null;
    return (
      <Pressable
        style={[
          themedStyles.unreadJump,
          side === "left" ? themedStyles.unreadJumpLeft : themedStyles.unreadJumpRight,
        ]}
        onPress={() => {
          Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
          scrollToButton(target.key);
        }}
        hitSlop={{ top: 8, bottom: 8 }}
        accessibilityRole="button"
        accessibilityLabel={`${target.count} unread ${side === "left" ? "before" : "after"} this point`}
      >
        <View style={[themedStyles.unreadJumpPill, { backgroundColor: theme.colors.primary }]}>
          {side === "left" && (
            <IconSymbol name="chevron.left" size={11} color={theme.colors.background} />
          )}
          <Text style={[themedStyles.unreadJumpText, { color: theme.colors.background }]}>
            {target.count}
          </Text>
          {side === "right" && (
            <IconSymbol name="chevron.right" size={11} color={theme.colors.background} />
          )}
        </View>
      </Pressable>
    );
  };

  if (rooms.length === 0) {
    return null;
  }

  const renderRoom = (room: GroupRoomWithConversation, index: number) => {
    const isSelected = room.room_id === selectedRoomId;
    const hasUnread = (room.unread_count ?? 0) > 0;
    const hasUnreadReactions = (room.unread_reaction_count ?? 0) > 0;

    const content = (
      <>
        <Text style={themedStyles.roomEmoji}>{room.emoji || "💬"}</Text>
        <Text
          style={[
            themedStyles.roomName,
            { color: isSelected ? theme.colors.primary : theme.colors.text },
            isSelected && themedStyles.roomNameSelected,
          ]}
          numberOfLines={1}
        >
          {room.name}
        </Text>
        {hasUnreadReactions && (
          <IconSymbol
            name="heart.fill"
            size={11}
            color={theme.colors.primary}
            style={themedStyles.reactionMark}
          />
        )}
        {hasUnread && (
          <View style={[themedStyles.unreadBadge, { backgroundColor: theme.colors.primary }]}>
            <Text style={[themedStyles.unreadText, { color: theme.colors.background }]}>
              {room.unread_count}
            </Text>
          </View>
        )}
      </>
    );

    return (
      <Animated.View
        key={room.room_id}
        // No `entering` animation: reanimated's staggered FadeIn.delay() entering
        // animations are unreliable on Android — when they don't fire the view
        // stays at its initial opacity (0), so the room buttons render on iOS but
        // are INVISIBLE on Android. A tab strip needs no per-item
        // fade; render statically at full opacity on both platforms.
        onLayout={e => handleButtonLayout(room.room_id, e)}
      >
        {isSelected && hasGlassSupport ? (
          <GlassView
            style={themedStyles.roomButtonGlass}
            glassEffectStyle="regular"
            tintColor="dark"
          >
            <Pressable
              onPress={() => handleRoomPress(room)}
              onLongPress={() => handleRoomLongPress(room)}
              delayLongPress={500}
              hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
              style={themedStyles.roomButtonInner}
            >
              {content}
            </Pressable>
          </GlassView>
        ) : (
          <Pressable
            onPress={() => handleRoomPress(room)}
            onLongPress={() => handleRoomLongPress(room)}
            delayLongPress={500}
            hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
            style={[themedStyles.roomButton, isSelected && themedStyles.roomButtonSelected]}
          >
            {content}
          </Pressable>
        )}
      </Animated.View>
    );
  };

  const renderGeneralButton = () => {
    const isSelected = selectedRoomId === null;
    const hasUnread = generalUnreadCount > 0;
    const hasUnreadReactions = generalUnreadReactionCount > 0;

    const content = (
      <>
        <Text style={themedStyles.roomEmoji}>💬</Text>
        <Text
          style={[
            themedStyles.roomName,
            { color: isSelected ? theme.colors.primary : theme.colors.text },
            isSelected && themedStyles.roomNameSelected,
          ]}
        >
          General
        </Text>
        {hasUnreadReactions && (
          <IconSymbol
            name="heart.fill"
            size={11}
            color={theme.colors.primary}
            style={themedStyles.reactionMark}
          />
        )}
        {hasUnread && (
          <View style={[themedStyles.unreadBadge, { backgroundColor: theme.colors.primary }]}>
            <Text style={[themedStyles.unreadText, { color: theme.colors.background }]}>
              {generalUnreadCount}
            </Text>
          </View>
        )}
      </>
    );

    const handlePress = () => {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      onSelectRoom(null);
      scrollToButton("general");
    };

    return (
      <Animated.View onLayout={e => handleButtonLayout("general", e)}>
        {isSelected && hasGlassSupport ? (
          <GlassView
            style={themedStyles.roomButtonGlass}
            glassEffectStyle="regular"
            tintColor="dark"
          >
            <Pressable
              onPress={handlePress}
              hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
              style={themedStyles.roomButtonInner}
            >
              {content}
            </Pressable>
          </GlassView>
        ) : (
          <Pressable
            onPress={handlePress}
            hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
            style={[themedStyles.roomButton, isSelected && themedStyles.roomButtonSelected]}
          >
            {content}
          </Pressable>
        )}
      </Animated.View>
    );
  };

  const scrollViewContent = (
    <ScrollView
      ref={scrollRef}
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={themedStyles.scrollContent}
      style={themedStyles.scrollView}
      scrollEnabled={true}
      nestedScrollEnabled={true}
      keyboardShouldPersistTaps="handled"
      onLayout={handleScrollViewLayout}
      onScroll={handleScroll}
      onMomentumScrollEnd={handleScroll}
      onScrollEndDrag={handleScroll}
      scrollEventThrottle={16}
    >
      {renderGeneralButton()}
      {rooms.map((room, index) => renderRoom(room, index))}
    </ScrollView>
  );

  const panelContent = (
    <>
      {scrollViewContent}
      {renderUnreadJump("left")}
      {renderUnreadJump("right")}
    </>
  );

  return (
    <View style={[themedStyles.container, { top: sliderTop }]} pointerEvents="box-none">
      <PrivacyShield kind="text" clipChildren>
        {hasGlassSupport ? (
          <GlassView
            style={themedStyles.glassView}
            glassEffectStyle="regular"
            tintColor="dark"
            isInteractive
            pointerEvents="box-none"
          >
            {panelContent}
          </GlassView>
        ) : Platform.OS === "android" ? (
          <View style={[themedStyles.fallbackPanel, { backgroundColor: "rgba(40, 40, 40, 0.95)" }]}>
            {panelContent}
          </View>
        ) : (
          <BlurView
            intensity={80}
            tint="dark"
            style={[themedStyles.fallbackPanel, { backgroundColor: "rgba(255, 255, 255, 0.08)" }]}
          >
            {panelContent}
          </BlurView>
        )}
      </PrivacyShield>
    </View>
  );
}
