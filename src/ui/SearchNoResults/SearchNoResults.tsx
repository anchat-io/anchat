/**
 * SearchNoResults
 *
 * What a list says when a search found nothing. "No chats yet" and "No results
 * for this search" are two different facts: the first tells someone their list
 * is empty and offers to fill it, the second that only this search came up
 * empty. The Chats, Friends and Calls screens showed the first for both.
 *
 * Centered in the space a person can see while searching: below the screen's
 * header and above the keyboard and the floating search bar that rides on it
 * (FloatingSearchBar). Centered on the whole screen instead, it sat behind the
 * keyboard.
 */
import React from "react";
import { Text, View } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { useTheme } from "@/ui/theme";
import { createStyles, SEARCH_BAR_CLEARANCE } from "./SearchNoResults.styles";

interface SearchNoResultsProps {
  /** What was searched for, shown back as typed. */
  query: string;
  /** Height of the screen's floating header, which the block must clear. */
  topInset: number;
}

export function SearchNoResults({ query, topInset }: SearchNoResultsProps) {
  const { theme } = useTheme();
  const styles = React.useMemo(() => createStyles(theme), [theme]);
  // The library's state, the same source the search bar rides on: it does
  // not drop a hide the way React Native's Keyboard events can.
  const keyboardHeight = useKeyboardState(s => s.height);

  return (
    <View
      style={[
        styles.overlay,
        { paddingTop: topInset, paddingBottom: keyboardHeight + SEARCH_BAR_CLEARANCE },
      ]}
      pointerEvents="none"
    >
      <View style={styles.iconCircle}>
        <IconSymbol name="magnifyingglass" size={30} color={theme.colors.primary} />
      </View>
      <Text style={styles.title} numberOfLines={2}>
        No results for “{query.trim()}”
      </Text>
      <Text style={styles.subtitle}>Check the spelling, or try a shorter search.</Text>
    </View>
  );
}
