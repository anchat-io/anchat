/**
 * AllListPage: the full-screen list page behind a tab's "See all N": the
 * floating `InnerGlassHeader` with the phone's own back button, then a bordered search
 * field with an optional add button of the same height beside it, fixed under the header,
 * then the list the caller draws as children, which scrolls beneath it. It is a page OWNED by the screen that shows it (an absolute view that
 * slides in from the right, not a route): that screen's sheets and handlers stay its own.
 * Used by the Members page (`AllMembersPage`) and the Rooms page (`AllRoomsPage`).
 */

import React from "react";
import { BackHandler, ScrollView, View } from "react-native";
import Animated, { SlideInRight, SlideOutRight } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { InnerGlassHeader } from "@/ui/InnerGlassHeader";
import { Pressable } from "@/ui/motion";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { PrivateTextInput } from "@/ui/PrivateTextInput";
import { styles } from "./AllListPage.styles";

/** The floating header's height below the status bar (as on the Add friend screens). */
const HEADER_CLEARANCE = 72;

export interface AllListPageProps {
  title: string;
  searchPlaceholder: string;
  query: string;
  onQueryChange: (query: string) => void;
  /** The add button beside the search field; omitted for those who may not add. */
  onAdd?: () => void;
  addLabel?: string;
  onClose: () => void;
  background: string;
  theme: { colors: { border: string; primary: string; text: string; textSecondary: string } };
  children: React.ReactNode;
}

export function AllListPage({
  title,
  searchPlaceholder,
  query,
  onQueryChange,
  onAdd,
  addLabel,
  onClose,
  background,
  theme,
  children,
}: AllListPageProps) {
  const insets = useSafeAreaInsets();

  // Android's back button closes the page, not the group screen under it.
  React.useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      onClose();
      return true;
    });
    return () => sub.remove();
  }, [onClose]);

  return (
    <Animated.View
      entering={SlideInRight}
      exiting={SlideOutRight}
      style={[styles.page, { backgroundColor: background }]}
    >
      <InnerGlassHeader title={title} onBackPress={onClose} />
      {/* The search stays put under the header while the list scrolls beneath it: a long
          list is searched from wherever it was scrolled to. */}
      <View style={[styles.content, { paddingTop: insets.top + HEADER_CLEARANCE }]}>
        <View style={styles.searchRow}>
          <View style={[styles.searchInputRow, { borderColor: theme.colors.border }]}>
            <IconSymbol name="magnifyingglass" size={16} color={theme.colors.textSecondary} />
            <PrivateTextInput
              style={[styles.searchInput, { color: theme.colors.text }]}
              value={query}
              onChangeText={onQueryChange}
              placeholder={searchPlaceholder}
              placeholderTextColor={theme.colors.textSecondary}
              autoCapitalize="none"
              noSuggestions
              returnKeyType="search"
            />
            {query.length > 0 && (
              <Pressable onPress={() => onQueryChange("")} hitSlop={12}>
                <IconSymbol name="xmark" size={16} color={theme.colors.textSecondary} />
              </Pressable>
            )}
          </View>
          {onAdd && (
            <Pressable
              onPress={onAdd}
              style={[styles.addButton, { borderColor: theme.colors.primary }]}
              accessibilityRole="button"
              accessibilityLabel={addLabel}
            >
              <IconSymbol name="plus" size={16} color={theme.colors.primary} />
            </Pressable>
          )}
        </View>
      </View>
      <ScrollView
        style={styles.list}
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 32 }]}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
      >
        {children}
      </ScrollView>
    </Animated.View>
  );
}
