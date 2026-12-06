/**
 * FolderPickerModal — files one conversation into a folder, or out of every
 * folder.
 *
 * A list rather than an action sheet because the folder set is user-made and
 * unbounded: an action sheet with twenty entries is unusable on Android and
 * truncated on iOS.
 *
 * There is no "None" row: taking a chat OUT of its folder is "Remove from
 * folder" in the long-press menu, which appears exactly when there is a folder
 * to leave. This modal answers one question — which folder — and a row that
 * answered a different one would be a second way to do something that already
 * has a first.
 */

import React from "react";
import { Text, Pressable, ScrollView } from "react-native";
import { AppModal, IconSymbol } from "@/ui";
import { useTheme } from "@/ui/theme";
import type { ConversationFolderRow } from "@/data/repositories/ConversationFolderRepository";
import { createStyles } from "./FolderPickerModal.styles";

export function FolderPickerModal({
  visible,
  folders,
  selectedFolderId,
  onClose,
  onSelect,
}: {
  visible: boolean;
  folders: ConversationFolderRow[];
  /** The folder the conversation is in now, or null when it is unfiled. */
  selectedFolderId: string | null;
  onClose: () => void;
  onSelect: (folderId: string) => void;
}) {
  const { theme } = useTheme();
  const styles = React.useMemo(() => createStyles(theme), [theme]);

  const rows = folders.map(f => ({ id: f.folder_id, name: f.name }));

  return (
    <AppModal visible={visible} onClose={onClose} title="Move to folder">
      <ScrollView style={styles.body} contentContainerStyle={styles.bodyContent}>
        {rows.map(row => {
          const selected = row.id === selectedFolderId;
          return (
            <Pressable
              key={row.id}
              style={[styles.row, { borderColor: theme.colors.border }]}
              onPress={() => onSelect(row.id)}
            >
              <Text style={[styles.rowText, { color: theme.colors.text }]} numberOfLines={1}>
                {row.name}
              </Text>
              {selected && <IconSymbol name="checkmark" size={18} color={theme.colors.primary} />}
            </Pressable>
          );
        })}
      </ScrollView>
    </AppModal>
  );
}
