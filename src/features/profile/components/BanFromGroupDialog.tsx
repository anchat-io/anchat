/**
 * BanFromGroupDialog
 *
 * What an admin is asked before banning someone from a group: the person is
 * named, the ban is described, and "Also block this person" is a separate choice
 * — off by default, because a ban is the group's fact and a block is the admin's
 * own (DMs, calls, requests). An Alert cannot hold a checkbox, so this is a modal.
 *
 * Nothing is sent from here: `onConfirm(alsoBlock)` hands the choice to the caller.
 */

import { useEffect, useState } from "react";
import { Switch, Text, TouchableOpacity, View } from "react-native";
import { LockAwareModal } from "@/ui/LockAwareModal";
import { banFromGroupCopy } from "@/shared/groupBanCopy";
import { styles } from "./BanFromGroupDialog.styles";

interface BanFromGroupDialogProps {
  /** Who is asked about; null closes the dialog. */
  target: { userId: string; name: string; isMember: boolean } | null;
  onCancel: () => void;
  onConfirm: (userId: string, alsoBlock: boolean) => void;
  theme: {
    colors: {
      surface: string;
      border: string;
      text: string;
      textSecondary: string;
    };
  };
}

export function BanFromGroupDialog({
  target,
  onCancel,
  onConfirm,
  theme,
}: BanFromGroupDialogProps) {
  const [alsoBlock, setAlsoBlock] = useState(false);
  // The choice is per question: a person asked about next starts at "off".
  useEffect(() => setAlsoBlock(false), [target?.userId]);

  const copy = target ? banFromGroupCopy(target.name, target.isMember) : null;
  return (
    <LockAwareModal visible={!!target} transparent animationType="fade" onRequestClose={onCancel}>
      <View style={styles.backdrop}>
        <View style={[styles.container, { backgroundColor: theme.colors.surface }]}>
          {copy && target && (
            <>
              <Text style={[styles.title, { color: theme.colors.text }]}>{copy.title}</Text>
              <Text style={[styles.message, { color: theme.colors.textSecondary }]}>
                {copy.message}
              </Text>
              <View style={[styles.optionRow, { borderColor: theme.colors.border }]}>
                <Text style={[styles.optionText, { color: theme.colors.text }]}>
                  {copy.alsoBlock}
                </Text>
                <Switch
                  accessibilityLabel={copy.alsoBlock}
                  value={alsoBlock}
                  onValueChange={setAlsoBlock}
                />
              </View>
              <View style={styles.buttons}>
                <TouchableOpacity onPress={onCancel} style={styles.cancelButton}>
                  <Text style={[styles.cancelText, { color: theme.colors.textSecondary }]}>
                    Cancel
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  onPress={() => onConfirm(target.userId, alsoBlock)}
                  style={styles.banButton}
                >
                  <Text style={styles.banText}>{copy.confirm}</Text>
                </TouchableOpacity>
              </View>
            </>
          )}
        </View>
      </View>
    </LockAwareModal>
  );
}
