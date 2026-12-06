/**
 * The results of an in-chat search: what the search knows
 * about itself on top (`searchStatusLines`), then every message found, newest
 * first — sender, date, and the text around the match with the match marked.
 * A tap hands the message id to the chat's own jump; nothing here scrolls.
 *
 * Drawn over the message list while a query is typed. Taps are kept while the
 * keyboard is up and a scroll does not dismiss it, so the results can be read
 * without the search closing under the finger.
 */

import React, { useCallback } from "react";
import { FlatList, Pressable, StyleSheet, Text, View } from "react-native";
import { Spinner } from "@/ui/motion";
import { useTheme } from "@/ui/theme";
import type { ConversationSearchState } from "../hooks/useConversationSearch";
import type { SearchHit } from "../search/conversationSearch";
import { searchStatusLines } from "../search/searchStatusText";

interface ChatSearchResultsProps {
  state: ConversationSearchState;
  viewerUserId: string | null;
  /** Space the chat's header takes over the list. */
  topInset: number;
  onSelect: (messageId: string) => void;
}

const DATE_FORMAT: Intl.DateTimeFormatOptions = { day: "numeric", month: "short", year: "numeric" };

function senderLabel(
  hit: SearchHit,
  senders: Record<string, string>,
  viewerUserId: string | null,
): string {
  if (hit.senderId === viewerUserId) return "You";
  const name = senders[hit.senderId];
  // undefined: still being looked up. Otherwise `peerDisplayName`'s text: a name, a
  // verified handle or the named state of a missing profile.
  return name ?? "";
}

export function ChatSearchResults({
  state,
  viewerUserId,
  topInset,
  onSelect,
}: ChatSearchResultsProps) {
  const { theme } = useTheme();
  const hits = state.phase === "searching" || state.phase === "complete" ? state.hits : [];
  const senders =
    state.phase === "searching" || state.phase === "complete" ? state.senders : undefined;

  const renderItem = useCallback(
    ({ item }: { item: SearchHit }) => (
      <Pressable
        onPress={() => onSelect(item.messageId)}
        style={({ pressed }) => [
          styles.row,
          { borderBottomColor: theme.colors.border },
          pressed && { backgroundColor: theme.colors.surface },
        ]}
      >
        <View style={styles.rowHeader}>
          <Text style={[styles.sender, { color: theme.colors.text }]} numberOfLines={1}>
            {senderLabel(item, senders ?? {}, viewerUserId)}
          </Text>
          <Text style={[styles.date, { color: theme.colors.textSecondary }]}>
            {new Date(item.sentAt).toLocaleDateString(undefined, DATE_FORMAT)}
          </Text>
        </View>
        <Text style={[styles.snippet, { color: theme.colors.textSecondary }]} numberOfLines={2}>
          {item.snippet.before}
          <Text style={[styles.match, { color: theme.colors.primary }]}>{item.snippet.match}</Text>
          {item.snippet.after}
        </Text>
      </Pressable>
    ),
    [onSelect, senders, theme, viewerUserId],
  );

  return (
    <View
      style={[
        StyleSheet.absoluteFill,
        { backgroundColor: theme.colors.background, paddingTop: topInset },
      ]}
    >
      <View style={[styles.status, { borderBottomColor: theme.colors.border }]}>
        {state.phase === "searching" && <Spinner size={20} tone="brand" style={styles.spinner} />}
        {searchStatusLines(state).map(line => (
          <Text key={line} style={[styles.statusLine, { color: theme.colors.textSecondary }]}>
            {line}
          </Text>
        ))}
      </View>
      <FlatList
        data={hits}
        keyExtractor={item => item.messageId}
        renderItem={renderItem}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="none"
      />
    </View>
  );
}

const styles = StyleSheet.create({
  status: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 4,
  },
  spinner: { alignSelf: "flex-start" },
  statusLine: { fontSize: 13 },
  row: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 2,
  },
  rowHeader: { flexDirection: "row", justifyContent: "space-between", gap: 8 },
  sender: { fontSize: 15, fontWeight: "600", flexShrink: 1 },
  date: { fontSize: 13 },
  snippet: { fontSize: 15 },
  match: { fontWeight: "700" },
});
