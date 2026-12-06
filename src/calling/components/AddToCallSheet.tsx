/**
 * The in-call Add: whom this account may add to
 * the call it is in — its friends who are friends of everyone in the call, as
 * the server computes them — picked up to the room left, then rung.
 *
 * Adding needs Premium or VIP: a Free account's tap on Add
 * is answered with the Premium sheet before this opens (`CallScreen`), and the
 * server's TIER_GATE is the same answer should it get here.
 */

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { FlatList, Pressable, StyleSheet, Text } from "react-native";
import { BusyLabel, Spinner } from "@/ui/motion";
import { showAlert } from "@/shared/alert";
import { AppModal } from "@/ui/AppModal/AppModal";
import { IconSymbol, UserAvatar } from "@/ui";
import { resolveUserAvatarInfo } from "@/shared/avatarContext";
import { useTheme } from "@/ui/theme";
import { useFriends } from "@/presentation/hooks/useFriends";
import { knownPeerName } from "@/shared/formatters/userDisplay";
import { logger } from "@/infrastructure/logger";
import type { CallManager } from "../managers/CallManager";
import {
  ADD_FAILURE_TEXT,
  NOBODY_ADDABLE,
  addFailureOf,
  addOutcome,
  pickerRows,
  toggleSelection,
  type PickerFriend,
} from "../mesh/addPicker";

interface AddToCallSheetProps {
  visible: boolean;
  userId: string;
  manager: CallManager;
  /** How many more the call takes (`slotsLeft`). */
  slots: number;
  onClose: () => void;
}

type Load = { kind: "loading" } | { kind: "ready"; ids: string[] } | { kind: "failed" };

export function AddToCallSheet({ visible, userId, manager, slots, onClose }: AddToCallSheetProps) {
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const { friends } = useFriends({ userId });
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [selected, setSelected] = useState<string[]>([]);
  const [sending, setSending] = useState(false);

  useEffect(() => {
    if (!visible) return;
    setSelected([]);
    setLoad({ kind: "loading" });
    let live = true;
    manager.listAddable().then(
      ids => live && setLoad({ kind: "ready", ids }),
      (err: unknown) => {
        logger.warn("call.mesh.addable_failed", { error: String(err) });
        if (live) setLoad({ kind: "failed" });
      },
    );
    return () => {
      live = false;
    };
  }, [visible, manager]);

  const known: PickerFriend[] = useMemo(
    () =>
      friends.flatMap(f => {
        if (!f.user_id) return [];
        // One reading of the pair for every avatar (the
        // sheet passed no isUserAvatar, so an encrypted upload never opened).
        const avatar = resolveUserAvatarInfo(f);
        return [
          {
            userId: f.user_id,
            displayName: knownPeerName(f) ?? "Friend",
            avatarUrl: f.profile_picture_url || undefined,
            avatarEncryptionKey: avatar.encryptionKey,
            isUserAvatar: avatar.isCustom,
          },
        ];
      }),
    [friends],
  );
  const rows = load.kind === "ready" ? pickerRows(load.ids, known) : [];
  const nameOf = useCallback(
    (id: string) => known.find(f => f.userId === id)?.displayName ?? "Friend",
    [known],
  );

  const send = useCallback(async () => {
    if (selected.length === 0) return;
    setSending(true);
    try {
      const outcome = addOutcome(await manager.addToCall(selected), nameOf);
      if (outcome.notice) showAlert("Not everyone was added", outcome.notice);
      onClose();
    } catch (err) {
      const failure = addFailureOf(err);
      logger.warn("call.mesh.add_failed", { failure, error: String(err) });
      showAlert(ADD_FAILURE_TEXT[failure].title, ADD_FAILURE_TEXT[failure].body);
    } finally {
      setSending(false);
    }
  }, [selected, manager, nameOf, onClose]);

  return (
    <AppModal visible={visible} onClose={onClose} title="Add to call">
      {load.kind === "loading" ? (
        <Spinner size={20} tone="brand" style={styles.state} />
      ) : load.kind === "failed" ? (
        <Text style={styles.state}>{ADD_FAILURE_TEXT.unreachable.body}</Text>
      ) : rows.length === 0 ? (
        <Text style={styles.state}>{NOBODY_ADDABLE}</Text>
      ) : (
        <FlatList
          data={rows}
          keyExtractor={r => r.userId}
          renderItem={({ item }) => {
            const on = selected.includes(item.userId);
            return (
              <Pressable
                style={styles.row}
                onPress={() => setSelected(s => toggleSelection(s, item.userId, slots))}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: on }}
              >
                <UserAvatar
                  displayName={item.displayName}
                  avatarUrl={item.avatarUrl}
                  userId={item.userId}
                  size={40}
                  encryptionKey={item.avatarEncryptionKey}
                  isUserAvatar={item.isUserAvatar}
                />
                <Text style={styles.name} numberOfLines={1}>
                  {item.displayName}
                </Text>
                <IconSymbol
                  name={on ? "checkmark.circle.fill" : "circle"}
                  size={22}
                  color={on ? theme.colors.primary : theme.colors.text}
                />
              </Pressable>
            );
          }}
        />
      )}
      <Pressable
        style={[styles.addButton, (selected.length === 0 || sending) && styles.addDisabled]}
        disabled={selected.length === 0 || sending}
        onPress={() => void send()}
        accessibilityRole="button"
      >
        {/* The label turns into the app's spinner while the add runs, the button
            keeping its size. */}
        <BusyLabel busy={sending} tone="onPrimary">
          <Text style={styles.addText}>
            {`Add${selected.length > 0 ? ` (${selected.length})` : ""}`}
          </Text>
        </BusyLabel>
      </Pressable>
    </AppModal>
  );
}

function createStyles(theme: { colors: { text: string; primary: string; background: string } }) {
  return StyleSheet.create({
    state: { margin: 24, color: theme.colors.text, textAlign: "center" },
    row: { flexDirection: "row", alignItems: "center", gap: 12, padding: 12 },
    name: { flex: 1, color: theme.colors.text, fontSize: 16 },
    addButton: {
      margin: 16,
      padding: 14,
      borderRadius: 12,
      alignItems: "center",
      backgroundColor: theme.colors.primary,
    },
    addDisabled: { opacity: 0.4 },
    addText: { color: theme.colors.background, fontWeight: "600" },
  });
}
