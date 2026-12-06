/**
 * Reusable Reaction Picker Component
 * Used in message context menus for emoji reactions
 * Horizontally scrollable when collapsed, grid with search when expanded
 */

import React, { useState, useMemo, useEffect } from "react";
import { View, Text, ViewStyle, ScrollView, InteractionManager, Pressable } from "react-native";
import { PrivateTextInput } from "@/ui/PrivateTextInput";
import Animated, { LinearTransition, ReduceMotion } from "react-native-reanimated";
import { fireHaptic } from "@/ui/motion";
import { motion } from "@/ui/theme/motion";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import { IconSymbol } from "@/ui/IconSymbol";
import { styles } from "./ReactionPicker.styles";
import { useTheme } from "@/ui/theme";
import { EMOJI_CATEGORIES, ALL_EMOJIS, EMOJI_KEYWORDS } from "@/ui/emojiCatalog";

// Primary row emojis (always visible, scrollable when collapsed)
const COMMON_REACTIONS = [
  "👍",
  "❤️",
  "🔥",
  "🚀",
  "🙏",
  "😂",
  "😁",
  "🙂",
  "😉",
  "👀",
  "🫡",
  "👏",
  "🎉",
  "😍",
  "😮",
  "😢",
  "🤔",
  "👎",
];

/** One row of six emoji, or a category header. Both have a fixed height. */
type EmojiListItem = { kind: "header"; name: string } | { kind: "row"; emojis: string[] };

// expandedScrollView is capped at 162px and a row is 54 tall, so three rows are
// ever visible. Eight items — headers included — fills that with room to spare
// for a flick, while being ~6% of the tree the grid used to mount up front.
const INITIAL_MOUNTED_ITEMS = 8;

interface ReactionPickerProps {
  onSelectEmoji: (emoji: string) => void;
  colorScheme?: "light" | "dark";
  style?: ViewStyle;
}

export function ReactionPicker({
  onSelectEmoji,
  colorScheme = "dark",
  style,
}: ReactionPickerProps) {
  const { theme } = useTheme();
  const hasGlassSupport = isLiquidGlassAvailable();
  const [isExpanded, setIsExpanded] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");

  // No animation is scheduled here. `LinearTransition` on the container below
  // animates the size change declaratively, which is why this only flips state.
  const toggleExpand = () => {
    setIsExpanded(!isExpanded);
    if (isExpanded) {
      setSearchQuery("");
    }
  };

  // Build the grid as SECTIONS so we can render visible category headers.
  // No search → one section per category (with a header). Searching → a single
  // flat, header-less section of the filtered results.
  const sections = useMemo<{ name: string | null; rows: string[][] }[]>(() => {
    const chunk6 = (arr: string[]): string[][] => {
      const rows: string[][] = [];
      for (let i = 0; i < arr.length; i += 6) rows.push(arr.slice(i, i + 6));
      return rows;
    };
    const query = searchQuery.trim().toLowerCase();
    if (!query) {
      return EMOJI_CATEGORIES.map(c => ({ name: c.name, rows: chunk6(c.emojis) }));
    }
    const filtered = ALL_EMOJIS.filter(e => (EMOJI_KEYWORDS[e] ?? []).some(k => k.includes(query)));
    return filtered.length > 0 ? [{ name: null, rows: chunk6(filtered) }] : [];
  }, [searchQuery]);

  // Flatten the sections into ONE list of fixed-height rows.
  //
  // The expanded grid holds ~535 emoji. As a ScrollView of nested maps that was
  // ~1200 native views mounted the instant `isExpanded` flipped, and the picker
  // visibly waited for all of them. LayoutAnimation being a no-op hid
  // it: the grid snapped in whenever the render happened to finish, so the cost
  // read as "abrupt" rather than "slow". Animating for real made the wait
  // visible — the animation did not cause it.
  //
  // A category header and an emoji row both have a height fixed by the
  // stylesheet, so the list can place every item without measuring any of them
  // and mount only the handful on screen.
  const listItems = useMemo<EmojiListItem[]>(() => {
    const items: EmojiListItem[] = [];
    for (const section of sections) {
      if (section.name) items.push({ kind: "header", name: section.name });
      for (const row of section.rows) items.push({ kind: "row", emojis: row });
    }
    return items;
  }, [sections]);

  /**
   * MOUNT WHAT FITS, THEN THE REST.
   *
   * The grid holds ~535 emoji — as one tree that is ~1200 native views created
   * the instant `isExpanded` flips, and the picker visibly waited for all of
   * them. LayoutAnimation being a no-op used to hide it: the grid appeared
   * whenever the render happened to finish, so the cost read as "abrupt"
   * rather than "slow". Animating for real made the wait visible; the animation
   * never caused it.
   *
   * NOT a VirtualizedList. `expandedScrollView` is capped at 162px — three rows
   * — so this is a small scroller inside the context menu's own tall one, and
   * nesting two vertical virtualised lists makes them fight over windowing (RN
   * warns about exactly this). The problem was never scrolling; it was mounting
   * everything at once.
   *
   * So: enough rows to fill the window and a little past it, immediately; the
   * remaining ~90 once the interaction that opened the picker has finished, on
   * a frame where nobody is waiting. Scrolling before that lands is possible
   * only by flicking faster than one frame after the tap.
   */
  const [mountAll, setMountAll] = useState(false);

  useEffect(() => {
    if (!isExpanded) {
      setMountAll(false);
      return;
    }
    const handle = InteractionManager.runAfterInteractions(() => setMountAll(true));
    return () => handle.cancel();
  }, [isExpanded]);

  // A search rebuilds the list into something much smaller, and the user is
  // waiting on the result — no reason to stage that one.
  const visibleItems = useMemo(
    () => (mountAll || searchQuery.trim() ? listItems : listItems.slice(0, INITIAL_MOUNTED_ITEMS)),
    [listItems, mountAll, searchQuery],
  );

  const containerStyle: ViewStyle = {
    borderRadius: 24,
    backgroundColor: hasGlassSupport ? "transparent" : theme.colors.surface,
    paddingVertical: 10,
    marginBottom: 8,
    borderWidth: hasGlassSupport ? 0 : 1,
    borderColor: hasGlassSupport ? "transparent" : theme.colors.border,
  };

  const content = (
    <Pressable
      onPress={() => {
        /* Prevent closing menu */
      }}
    >
      {/*
       * The size change between collapsed row and expanded grid is animated
       * HERE, declaratively, rather than scheduled in the handler.
       *
       * It used to be `LayoutAnimation.configureNext`, which is a documented
       * no-op under the New Architecture (`newArchEnabled: true` in
       * app.config.js) — so the picker snapped open on both platforms and the
       * boot log carried the warning saying so. The Android-only
       * `setLayoutAnimationEnabledExperimental` opt-in above it was stale for
       * the same reason: it dated from when the API needed enabling on Android,
       * and by now it enabled nothing anywhere.
       */}
      <Animated.View
        layout={LinearTransition.duration(motion.duration.normal).reduceMotion(ReduceMotion.System)}
      >
        {isExpanded ? (
          // Expanded: Grid view with search
          <View>
            <View style={styles.expandedHeader}>
              <View style={styles.searchContainer}>
                <IconSymbol name="magnifyingglass" size={16} color="rgba(255, 255, 255, 0.5)" />
                <PrivateTextInput
                  style={styles.searchInput}
                  placeholder="Search emoji..."
                  placeholderTextColor="rgba(255, 255, 255, 0.4)"
                  value={searchQuery}
                  onChangeText={setSearchQuery}
                  autoCapitalize="none"
                  noSuggestions
                />
              </View>
              <Pressable
                style={({ pressed }) => [styles.collapseButton, pressed && styles.pressed]}
                onPress={toggleExpand}
                accessibilityRole="button"
                accessibilityLabel="Fewer emoji"
              >
                <IconSymbol name="chevron.up" size={16} color="rgba(255, 255, 255, 0.7)" />
              </Pressable>
            </View>
            <ScrollView
              style={styles.expandedScrollView}
              showsVerticalScrollIndicator={false}
              nestedScrollEnabled
              bounces
            >
              {visibleItems.length > 0 ? (
                visibleItems.map((item, index) =>
                  item.kind === "header" ? (
                    <Text key={`h-${item.name}`} style={styles.categoryHeader}>
                      {item.name}
                    </Text>
                  ) : (
                    <View key={`r-${index}`} style={styles.expandedRow}>
                      {item.emojis.map((emoji, emojiIndex) => (
                        <Pressable
                          key={emojiIndex}
                          style={({ pressed }) => [
                            styles.emojiButtonExpanded,
                            pressed && styles.pressed,
                          ]}
                          onPress={() => {
                            fireHaptic("selection");
                            onSelectEmoji(emoji);
                          }}
                          accessibilityRole="button"
                          accessibilityLabel={`React with ${emoji}`}
                        >
                          <Text style={styles.emojiExpanded}>{emoji}</Text>
                        </Pressable>
                      ))}
                      {/* Fill empty spots in last row */}
                      {item.emojis.length < 6 &&
                        [...Array(6 - item.emojis.length)].map((_, i) => (
                          <View key={`empty-${i}`} style={styles.emojiButtonExpanded} />
                        ))}
                    </View>
                  ),
                )
              ) : (
                <Text style={styles.noResultsText}>No emojis found</Text>
              )}
            </ScrollView>
          </View>
        ) : (
          // Collapsed: Horizontal scroll with expand button
          <View style={styles.primaryRow}>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.scrollContent}
              bounces={false}
              style={styles.scrollView}
              nestedScrollEnabled={true}
            >
              <View style={styles.reactionRow}>
                {COMMON_REACTIONS.map((emoji, index) => (
                  <Pressable
                    key={index}
                    style={({ pressed }) => [styles.emojiButton, pressed && styles.pressed]}
                    onPress={() => {
                      fireHaptic("selection");
                      onSelectEmoji(emoji);
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={`React with ${emoji}`}
                  >
                    <Text style={styles.emoji}>{emoji}</Text>
                  </Pressable>
                ))}
              </View>
            </ScrollView>

            <Pressable
              style={({ pressed }) => [styles.expandButton, pressed && styles.pressed]}
              onPress={toggleExpand}
              accessibilityRole="button"
              accessibilityLabel="More emoji"
            >
              <IconSymbol name="chevron.down" size={16} color="rgba(255, 255, 255, 0.7)" />
            </Pressable>
          </View>
        )}
      </Animated.View>
    </Pressable>
  );

  if (hasGlassSupport) {
    return (
      // "regular", as the actions menu under it: the "clear" glass drew no visible edge, so
      // the emoji floated with no panel around them.
      //
      // Not interactive: interactive glass is for a single control, and it claims the touch to
      // draw its own press. This panel holds two scrollers, so once the glass had rendered it
      // took every pan and the emoji list stopped scrolling. The emoji draw their own press.
      <GlassView
        style={[containerStyle, style]}
        glassEffectStyle="regular"
        isInteractive={false}
        tintColor={colorScheme === "dark" ? "dark" : "light"}
      >
        {content}
      </GlassView>
    );
  }

  return <View style={[containerStyle, style]}>{content}</View>;
}
