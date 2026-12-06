/**
 * FolderStrip — the folder chips above the chat list.
 *
 * ── "ALL" IS NOT A FOLDER ───────────────────────────────────────────────────
 *
 * It is the absence of a filter, and it is deliberately not a row in
 * conversation_folders. A stored "All" could be renamed, reordered or deleted,
 * and worse, it would break the rule the schema exists to enforce: every
 * conversation would be in All AND in a folder, so "one conversation, one
 * folder" would stop being true the moment the feature was used.
 *
 * ── THE STRIP APPEARS WITH THE FIRST FOLDER ─────────────────────────────────
 *
 * With no folders there is nothing to switch between, and a strip offering only
 * "All" is a control that cannot do anything. It appears when the first folder
 * is created and disappears when the last is deleted.
 *
 * ── UNREAD IS A DOT, NOT A COUNT ───────────────────────────────────────────
 *
 * Standing inside a folder, the list shows that folder and nothing else, so an
 * unread arriving in another folder has no way to reach the eye — the dot is
 * the only signal there is, and without it filing chats would quietly hide
 * them. A count belongs to RoomSlider, where the number is the point;
 * here the question is only "is there something over there", and the answer is
 * one bit — so the edge pills below carry the dot rather than a number.
 *
 * "All" carries the dot too, and it is on whenever ANY chat is unread — it
 * contains every conversation, so anything less would be a lie about what All
 * means.
 *
 * ── TOUCH REVEAL COVERS THE FOLDER NAMES ────────────────────────────────────
 *
 * A folder name is user-authored and can say as much as a chat title — "Work",
 * or a person's name. It is shielded exactly the way the pinned orbs directly
 * below shield theirs: the label alone, inside the pressable, so layout, the
 * unread dot and the press handling are untouched.
 *
 * "All" is NOT shielded. It is our word, not the user's, and it discloses
 * nothing; covering it would be a blur over a label that says "All".
 *
 * ── THE EDGE PILLS ──────────────────────────────────────────────────────────
 *
 * Same mechanism as RoomSlider's, and the geometry is copied from it
 * verbatim: a chip scrolled past either end takes its dot with it, and a signal
 * you cannot see is not a signal. The pill says which way to look and scrolls
 * there when tapped.
 *
 * The visibility test is RoomSlider's rule, and it is the dot — not the chip —
 * that decides. The dot is the last element in the chip, so it sits at
 * `x + width`, and the two edges behave differently because of that: on the
 * right it is the FIRST thing clipped while the name is still readable, and on
 * the left it is the LAST thing to go. Testing `x + width` on both sides is the
 * one rule that is early enough on the right and late enough on the left.
 */

import React, { useCallback, useMemo, useRef, useState } from "react";
import {
  View,
  Text,
  Pressable,
  Platform,
  ScrollView,
  LayoutChangeEvent,
  NativeScrollEvent,
  NativeSyntheticEvent,
} from "react-native";
import * as Haptics from "expo-haptics";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import { PrivacyShield } from "@/features/touchReveal";
import { IconSymbol } from "@/ui";
import { useTheme } from "@/ui/theme";
import { createStyles } from "./FolderStrip.styles";

interface FolderStripItem {
  folder_id: string;
  name: string;
}

/** The "All" chip's key in the layout map. Not a folder id — see the header. */
const ALL_KEY = "__all__";

interface ChipLayout {
  x: number;
  width: number;
}

/**
 * Pixels of tolerance on the visibility test. Layout and scroll offsets are
 * floats and land a fraction apart at the ends of the scroll; without slack the
 * strip flags a chip that is sitting fully on screen. (As in RoomSlider.)
 */
const EDGE_SLACK = 2;

export function FolderStrip({
  folders,
  activeFolderId,
  topSpacing,
  unreadFolderIds,
  hasUnreadAnywhere,
  onSelect,
  onLongPressFolder,
}: {
  folders: FolderStripItem[];
  /** null = All. */
  activeFolderId: string | null;
  /** Margin above the chips. The caller owns it — see FOLDER_STRIP_GAP. */
  topSpacing: number;
  /** Folders holding at least one unread conversation. */
  unreadFolderIds: Set<string>;
  /** Whether anything at all is unread — drives the dot on "All". */
  hasUnreadAnywhere: boolean;
  onSelect: (folderId: string | null) => void;
  onLongPressFolder: (folder: FolderStripItem) => void;
}) {
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const hasGlassSupport = isLiquidGlassAvailable();

  const scrollRef = useRef<ScrollView>(null);
  const chipLayouts = useRef<Map<string, ChipLayout>>(new Map());
  const scrollViewWidth = useRef(0);
  const [layoutVersion, setLayoutVersion] = useState(0);
  const [scrollX, setScrollX] = useState(0);

  const handleChipLayout = useCallback((key: string, event: LayoutChangeEvent) => {
    const { x, width } = event.nativeEvent.layout;
    const previous = chipLayouts.current.get(key);
    if (previous && previous.x === x && previous.width === width) return;
    chipLayouts.current.set(key, { x, width });
    // Only on a real change — onLayout fires on every relayout, and bumping
    // unconditionally would re-render in a loop.
    setLayoutVersion(version => version + 1);
  }, []);

  const handleScrollViewLayout = useCallback((event: LayoutChangeEvent) => {
    const { width } = event.nativeEvent.layout;
    if (scrollViewWidth.current === width) return;
    scrollViewWidth.current = width;
    setLayoutVersion(version => version + 1);
  }, []);

  // Also wired to onMomentumScrollEnd / onScrollEndDrag, not just onScroll:
  // throttled scroll events stop arriving before the list settles, so after a
  // fling the last onScroll can be several pixels short of the resting offset.
  // Nothing corrects it afterwards, and the strip would keep showing a jump
  // affordance for a chip that is now fully on screen.
  const handleScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    setScrollX(event.nativeEvent.contentOffset.x);
  }, []);

  const scrollToChip = useCallback((key: string) => {
    const layout = chipLayouts.current.get(key);
    if (!layout || !scrollRef.current) return;
    const { x, width } = layout;
    const viewWidth = scrollViewWidth.current;
    scrollRef.current.scrollTo({ x: Math.max(0, x - viewWidth / 2 + width / 2), animated: true });
  }, []);

  const unreadOutOfView = useMemo<{ left: string | null; right: string | null }>(() => {
    const viewWidth = scrollViewWidth.current;
    if (viewWidth <= 0) return { left: null, right: null };

    const viewLeft = scrollX;
    const viewRight = scrollX + viewWidth;

    // The NEAREST hidden chip on each side — that is where a tap goes. There is
    // no total to keep, because the payload is a dot rather than a count.
    let leftKey: string | null = null;
    let leftX = -Infinity;
    let rightKey: string | null = null;
    let rightX = Infinity;

    const consider = (key: string, unread: boolean) => {
      if (!unread) return;
      const layout = chipLayouts.current.get(key);
      if (!layout) return;
      // Where the dot sits — the right end of the chip. Both comparisons carry
      // EDGE_SLACK and both err toward "visible": at the extremes of the scroll
      // these two numbers are equal to within a fraction of a pixel, and
      // flagging on that noise puts a dot on the pill AND on a chip the user
      // can plainly see.
      const dotEdge = layout.x + layout.width;
      if (dotEdge <= viewLeft - EDGE_SLACK) {
        if (layout.x > leftX) {
          leftX = layout.x;
          leftKey = key;
        }
      } else if (dotEdge > viewRight + EDGE_SLACK) {
        if (layout.x < rightX) {
          rightX = layout.x;
          rightKey = key;
        }
      }
    };

    consider(ALL_KEY, hasUnreadAnywhere);
    for (const f of folders) consider(f.folder_id, unreadFolderIds.has(f.folder_id));

    return { left: leftKey, right: rightKey };
    // chipLayouts / scrollViewWidth are refs; layoutVersion is what makes a new
    // measurement recompute this.
  }, [folders, unreadFolderIds, hasUnreadAnywhere, scrollX, layoutVersion]);

  if (folders.length === 0) return null;

  /**
   * An unselected chip wears the SAME material as the header's title panel —
   * liquid glass where the device has it, and the header's own solid fallback
   * everywhere else — so the strip reads as part of the floating header stack
   * on all three surfaces instead of a flat pill that matches none of them.
   * Copied from GlassHeader.renderGlassPanel rather than re-invented.
   *
   * The SELECTED chip keeps its primary fill. Selection has to survive on a
   * surface whose whole point is to be barely there, and it is the one thing in
   * the strip that must read at a glance.
   */
  const chip = (
    key: string,
    label: string,
    active: boolean,
    unread: boolean,
    shieldLabel: boolean,
    onPress: () => void,
    onLongPress?: () => void,
  ) => {
    const body = (
      <Pressable
        onPress={() => {
          // Same weight the rooms answer a tab with — the same gesture on the
          // same kind of strip should feel the same.
          Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
          onPress();
        }}
        onLongPress={onLongPress}
        style={[
          styles.chip,
          active
            ? { backgroundColor: theme.colors.primary }
            : hasGlassSupport
              ? styles.chipGlassInner
              : styles.chipFallback,
        ]}
      >
        {shieldLabel ? (
          <PrivacyShield kind="text">
            <Text
              numberOfLines={1}
              style={[styles.chipText, { color: active ? "#000000" : theme.colors.text }]}
            >
              {label}
            </Text>
          </PrivacyShield>
        ) : (
          <Text
            numberOfLines={1}
            style={[styles.chipText, { color: active ? "#000000" : theme.colors.text }]}
          >
            {label}
          </Text>
        )}
        {/* Not rendered on the chip you are already standing on: the list below
          is the answer, and a dot there would point at what you can see. */}
        {unread && !active && (
          <View style={[styles.unreadDot, { backgroundColor: theme.colors.primary }]} />
        )}
      </Pressable>
    );

    // onLayout goes on the OUTER element, whatever it turns out to be — the
    // edge pills measure chip positions from it, and wrapping the pressable in
    // a GlassView without moving it would measure the inner box instead.
    if (!active && hasGlassSupport) {
      return (
        <GlassView
          key={key}
          onLayout={event => handleChipLayout(key, event)}
          style={styles.chipGlass}
          glassEffectStyle="regular"
          isInteractive
        >
          {body}
        </GlassView>
      );
    }
    return (
      <View key={key} onLayout={event => handleChipLayout(key, event)}>
        {body}
      </View>
    );
  };

  const renderUnreadJump = (side: "left" | "right") => {
    const targetKey = unreadOutOfView[side];
    if (!targetKey) return null;
    return (
      <Pressable
        style={[
          styles.unreadJump,
          side === "left" ? styles.unreadJumpLeft : styles.unreadJumpRight,
        ]}
        onPress={() => {
          Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
          scrollToChip(targetKey);
        }}
        hitSlop={{ top: 8, bottom: 8 }}
        accessibilityRole="button"
        accessibilityLabel={`Unread ${side === "left" ? "before" : "after"} this point`}
      >
        {/* Chevron in a pill, no count and no dot. RoomSlider's pill encloses a
            number; here the pill's presence IS the message — "unread, that
            way" — so anything inside it beside the arrow said it twice. */}
        <View style={[styles.unreadJumpPill, { backgroundColor: theme.colors.primary }]}>
          <IconSymbol
            name={side === "left" ? "chevron.left" : "chevron.right"}
            // Bigger on Android for the same APPARENT size. IconSymbol hands
            // `size` to two different things: iOS gets a size×size box that the
            // SF Symbol fills (scaleAspectFit), Android gets a MaterialIcons
            // FONT size, and the chevron glyph sits well inside its em box — so
            // the same number draws a visibly smaller arrow there.
            size={Platform.OS === "android" ? 22 : 18}
            color={theme.colors.background}
          />
        </View>
      </Pressable>
    );
  };

  return (
    <View style={[styles.container, { marginTop: topSpacing }]}>
      <ScrollView
        ref={scrollRef}
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.scroll}
        contentContainerStyle={styles.content}
        onLayout={handleScrollViewLayout}
        onScroll={handleScroll}
        onMomentumScrollEnd={handleScroll}
        onScrollEndDrag={handleScroll}
        scrollEventThrottle={16}
      >
        {chip(ALL_KEY, "All", activeFolderId === null, hasUnreadAnywhere, false, () =>
          onSelect(null),
        )}
        {folders.map(f =>
          chip(
            f.folder_id,
            f.name,
            activeFolderId === f.folder_id,
            unreadFolderIds.has(f.folder_id),
            true,
            () => onSelect(f.folder_id),
            () => {
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
              onLongPressFolder(f);
            },
          ),
        )}
      </ScrollView>
      {renderUnreadJump("left")}
      {renderUnreadJump("right")}
    </View>
  );
}
