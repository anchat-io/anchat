/**
 * FolderAddModal — fills an empty folder.
 *
 * The same picker as Add Friend: search box, multi-select rows, a footer CTA
 * that stays mounted and disabled. Deliberately not a second design — someone
 * who has picked people once should not have to learn a second way to pick
 * conversations.
 *
 * Multi-select, unlike FolderPickerModal's single choice, because the two
 * answer different questions. That one asks "where does this chat go", which
 * has one answer; this one asks "what goes in here", and filling a folder one
 * modal at a time would be the worst part of the feature.
 */

import React, { useMemo, useState } from "react";
import { View, Text, Pressable, FlatList } from "react-native";
import { PrivateTextInput } from "@/ui/PrivateTextInput";
import { AppModal, IconSymbol, UserAvatar } from "@/ui";
import { useTheme } from "@/ui/theme";
import { resolveUserAvatarInfo } from "@/shared/avatarContext";
import type { ConversationSummary } from "@/presentation/hooks/useSummaries";
import { createStyles } from "./FolderAddModal.styles";
import { peerDisplayName, verifiedHandle } from "@/shared/formatters/userDisplay";

interface Row {
  id: string;
  name: string;
  sub: string;
  avatarUrl?: string;
  userId?: string;
  encryptionKey?: string;
  isCustomAvatar: boolean;
  isGroup: boolean;
}

export function FolderAddModal({
  visible,
  folderName,
  candidates,
  currentUserId,
  onClose,
  onConfirm,
}: {
  visible: boolean;
  folderName: string;
  /** Conversations not already in this folder. Filtering is the caller's job. */
  candidates: ConversationSummary[];
  currentUserId?: string;
  onClose: () => void;
  onConfirm: (conversationIds: string[]) => void;
}) {
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());

  // Cleared on each open rather than on close: the modal stays mounted, and a
  // second visit that inherited the last selection would file chats the user
  // never picked this time.
  React.useEffect(() => {
    if (visible) {
      setQuery("");
      setSelected(new Set());
    }
  }, [visible]);

  // A custom avatar is encrypted, so UserAvatar refuses to fetch it without the
  // key and rightly says so. Groups carry their own avatar and take none.
  const rows = useMemo(
    () =>
      candidates
        .map(s => {
          const isGroup = s.conversation.conversation_type !== "DIRECT";
          const info = isGroup ? undefined : resolveUserAvatarInfo(s.otherUser);
          return {
            id: s.conversation.conversation_id,
            name: s.conversation.name || peerDisplayName(s.otherUser),
            avatarUrl: isGroup ? s.conversation.avatar_url : s.otherUser?.profile_picture_url,
            sub: isGroup
              ? s.conversation.is_public && s.conversation.slug
                ? `@${s.conversation.slug}`
                : "Private group"
              : (verifiedHandle(s.otherUser) ?? ""),
            userId: isGroup ? currentUserId : s.otherUser?.user_id,
            encryptionKey: info?.encryptionKey,
            isCustomAvatar: !!info?.isCustom,
            isGroup,
          };
        })
        .filter(r => !!r.id) as Row[],
    [candidates, currentUserId],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? rows.filter(r => r.name.toLowerCase().includes(q)) : rows;
  }, [rows, query]);

  const toggle = (id: string) =>
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <AppModal visible={visible} onClose={onClose} title={`Add to ${folderName}`}>
      <View style={styles.modalContainer}>
        <View style={styles.searchBox}>
          <View style={[styles.searchInputRow, { borderColor: theme.colors.border }]}>
            <PrivateTextInput
              style={[styles.searchInput, { color: theme.colors.text }]}
              value={query}
              onChangeText={setQuery}
              placeholder="Search conversations..."
              placeholderTextColor={theme.colors.textSecondary}
              autoCapitalize="none"
              noSuggestions
            />
            {query.length > 0 && (
              <Pressable onPress={() => setQuery("")} hitSlop={12}>
                <IconSymbol name="xmark" size={16} color={theme.colors.textSecondary} />
              </Pressable>
            )}
          </View>
        </View>
        <FlatList
          data={filtered}
          keyExtractor={item => item.id}
          contentContainerStyle={styles.listContent}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          ListEmptyComponent={
            <View style={styles.modalEmpty}>
              <IconSymbol name="magnifyingglass" size={48} color={theme.colors.textSecondary} />
              <Text style={[styles.emptyText, { marginTop: 16 }]}>
                {query.trim() ? "No conversations match" : "Every chat is already in this folder"}
              </Text>
            </View>
          }
          renderItem={({ item }) => {
            const isSelected = selected.has(item.id);
            return (
              <Pressable
                style={[
                  styles.row,
                  { backgroundColor: isSelected ? "rgba(0, 206, 209, 0.1)" : "transparent" },
                ]}
                onPress={() => toggle(item.id)}
              >
                <UserAvatar
                  size="medium"
                  // Square for groups, round for people — the same distinction
                  // the chat list draws, so a group reads as a group in both.
                  variant={item.isGroup ? "rounded" : "circular"}
                  displayName={item.name}
                  avatarUrl={item.avatarUrl}
                  userId={item.userId}
                  encryptionKey={item.encryptionKey}
                  isUserAvatar={item.isCustomAvatar}
                  isGroupAvatar={item.isGroup}
                />
                <View style={styles.rowInfo}>
                  <Text style={styles.rowName} numberOfLines={1}>
                    {item.name}
                  </Text>
                  {!!item.sub && (
                    <Text style={styles.rowSub} numberOfLines={1}>
                      {item.sub}
                    </Text>
                  )}
                </View>
                {isSelected && (
                  <View style={styles.selectedIndicator}>
                    <View style={styles.checkmarkCircle}>
                      <IconSymbol name="checkmark" size={14} color="#000000" />
                    </View>
                  </View>
                )}
              </Pressable>
            );
          }}
        />
        <View
          style={[
            styles.footer,
            { backgroundColor: theme.colors.background, borderTopColor: theme.colors.border },
          ]}
        >
          <Pressable
            style={[
              styles.ctaButton,
              { backgroundColor: theme.colors.primary },
              selected.size === 0 && styles.ctaButtonDisabled,
            ]}
            onPress={() => onConfirm([...selected])}
            disabled={selected.size === 0}
          >
            <Text style={styles.ctaText}>
              {selected.size > 1 ? `Add ${selected.size} chats` : "Add chat"}
            </Text>
          </Pressable>
        </View>
      </View>
    </AppModal>
  );
}
