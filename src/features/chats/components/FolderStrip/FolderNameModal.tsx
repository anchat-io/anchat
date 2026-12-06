/**
 * FolderNameModal — names a folder, whether it is being created or renamed.
 *
 * One modal for both because they are the same question asked about a different
 * subject. Two would be two places for the trimming and the length limit to
 * drift, and the limit is not cosmetic: the name has to fit a chip, and the
 * server rejects anything past it.
 */

import React, { useEffect, useRef, useState } from "react";
import { View, Text, Pressable } from "react-native";
import { PrivateTextInput, type PrivateTextInputRef } from "@/ui/PrivateTextInput";
import { AppModal } from "@/ui";
import { useTheme } from "@/ui/theme";
import { createStyles } from "./FolderNameModal.styles";

/** Mirrors maxNameLen in conversation-folder-set — a longer name is rejected there. */
const MAX_FOLDER_NAME = 60;

export function FolderNameModal({
  visible,
  initialName,
  onClose,
  onSubmit,
}: {
  visible: boolean;
  initialName: string;
  onClose: () => void;
  onSubmit: (name: string) => void | Promise<void>;
}) {
  const { theme } = useTheme();
  const styles = React.useMemo(() => createStyles(theme), [theme]);
  const [name, setName] = useState(initialName);
  const inputRef = useRef<PrivateTextInputRef>(null);

  // Reset on each open rather than on mount: the modal stays mounted between
  // uses, so without this a rename would inherit whatever was typed last time.
  //
  // And the keyboard is raised imperatively, for the same reason. `autoFocus`
  // fires once, when the input MOUNTS — which here is while the modal is still
  // invisible, so on Android the field was focused in a window that did not
  // exist yet and the keyboard never came up; reopening never re-ran it. The
  // ref-plus-delay is what every other modal input in this app already does
  // (SettingsScreen), and it waits out the slide animation
  // that owns the window until it finishes.
  useEffect(() => {
    if (!visible) return;
    setName(initialName);
    const t = setTimeout(() => inputRef.current?.focus(), 100);
    return () => clearTimeout(t);
  }, [visible, initialName]);

  const trimmed = name.trim();
  const canSubmit = trimmed.length > 0 && trimmed.length <= MAX_FOLDER_NAME;

  return (
    <AppModal
      visible={visible}
      onClose={onClose}
      title={initialName ? "Rename folder" : "New folder"}
    >
      <View style={styles.body}>
        <PrivateTextInput
          ref={inputRef}
          style={[styles.input, { color: theme.colors.text, borderColor: theme.colors.border }]}
          value={name}
          onChangeText={setName}
          placeholder="Folder name"
          placeholderTextColor={theme.colors.textSecondary}
          maxLength={MAX_FOLDER_NAME}
          returnKeyType="done"
          onSubmitEditing={() => canSubmit && void onSubmit(trimmed)}
        />
        <Pressable
          style={[
            styles.cta,
            { backgroundColor: theme.colors.primary },
            !canSubmit && styles.ctaDisabled,
          ]}
          disabled={!canSubmit}
          onPress={() => void onSubmit(trimmed)}
        >
          <Text style={styles.ctaText}>{initialName ? "Rename" : "Create folder"}</Text>
        </Pressable>
      </View>
    </AppModal>
  );
}
