/**
 * TransferOwnershipModal
 *
 * Shown when a group OWNER leaves and there is at least one other ADMIN. The
 * owner picks an admin to take over (transfer + leave, atomic — see
 * transferGroupOwnership), or deletes the group entirely instead. If there are no
 * other admins the caller never opens this modal — the leave collapses to a
 * delete (nobody can take over).
 *
 * A private group's heir must have offered to take it first:
 * `note` says so above the list (`PRIVATE_GROUP_TRANSFER_NOTE`, from useGroupExitFlow).
 */
import type { User } from "@/db/types";
import React from "react";
import { View, Text, Pressable, ScrollView } from "react-native";
import { LockAwareModal } from "@/ui/LockAwareModal";
import type { Theme } from "@/ui/theme";
import { MemberItem } from "./MemberItem";
import { styles } from "./TransferOwnershipModal.styles";

const DANGER = "#EF4444";

interface TransferOwnershipModalProps {
  visible: boolean;
  /** Eligible successors — other members whose role is ADMIN. */
  candidates: User[];
  /** A line above the list (a private group's heir offers first); null for none. */
  note?: string | null;
  onSelect: (userId: string) => void;
  onDeleteInstead: () => void;
  onClose: () => void;
  theme: Theme;
}

export function TransferOwnershipModal({
  visible,
  candidates,
  note,
  onSelect,
  onDeleteInstead,
  onClose,
  theme,
}: TransferOwnershipModalProps) {
  return (
    <LockAwareModal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose} />
      <View style={[styles.sheet, { backgroundColor: theme.colors.background }]}>
        <Text style={[styles.title, { color: theme.colors.text }]}>Choose a new owner</Text>
        <Text style={[styles.subtitle, { color: theme.colors.textSecondary }]}>
          You&apos;re leaving this group. Pick an admin to take over as owner, or delete the group
          entirely.
        </Text>
        {note ? (
          <Text style={[styles.subtitle, { color: theme.colors.textSecondary }]}>{note}</Text>
        ) : null}

        <ScrollView style={styles.list} keyboardShouldPersistTaps="handled">
          {candidates.map(c => (
            <MemberItem
              key={c.user_id}
              member={c}
              isCurrentUser={false}
              memberRole="ADMIN"
              canManage={false}
              onManage={() => {}}
              onPress={() => c.user_id && onSelect(c.user_id)}
              theme={theme}
            />
          ))}
        </ScrollView>

        <Pressable style={[styles.deleteButton, { borderColor: DANGER }]} onPress={onDeleteInstead}>
          <Text style={[styles.deleteText, { color: DANGER }]}>Delete group instead</Text>
        </Pressable>
        <Pressable style={styles.cancelButton} onPress={onClose}>
          <Text style={[styles.cancelText, { color: theme.colors.textSecondary }]}>Cancel</Text>
        </Pressable>
      </View>
    </LockAwareModal>
  );
}
