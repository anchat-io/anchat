/**
 * FolderReorderModal — arrange the chat folders by dragging.
 *
 * A vertical sheet rather than dragging the chips where they are: the chips live
 * in a horizontal scroller, and their long-press already opens Rename / Delete,
 * so a drag there would fight both the scroll and that menu.
 *
 * Rows sit at fixed slots. The row under the finger follows it; every other row
 * springs to the slot `moveItem` gives it each time the finger crosses a row,
 * all on the UI thread. Nothing is written while dragging — the order is handed
 * back once, on Done — and Close leaves the folders exactly as they were.
 */

import React, { useCallback, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { GestureDetector, GestureHandlerRootView, ScrollView } from "react-native-gesture-handler";
import Animated, { type SharedValue } from "react-native-reanimated";
import { AppModal, IconSymbol } from "@/ui";
import { useTheme } from "@/ui/theme";
import type { ConversationFolderRow } from "@/data/repositories/ConversationFolderRepository";
import { createStyles, ROW_GAP } from "./FolderReorderModal.styles";
import { ROW_STEP, useReorderActions, useReorderSession, useRowDrag } from "./useFolderReorder";

const HANDLE_ICON_SIZE = 20;

type Styles = ReturnType<typeof createStyles>;

interface RowColors {
  text: string;
  textSecondary: string;
  border: string;
  background: string;
}

interface ReorderRowProps {
  folder: ConversationFolderRow;
  slot: number;
  count: number;
  order: SharedValue<string[]>;
  onDrop: (order: string[]) => void;
  onStep: (folderId: string, delta: -1 | 1) => void;
  styles: Styles;
  colors: RowColors;
}

function ReorderRow({
  folder,
  slot,
  count,
  order,
  onDrop,
  onStep,
  styles,
  colors,
}: ReorderRowProps) {
  const { drag, placed } = useRowDrag(folder.folder_id, slot, order, onDrop);
  return (
    <Animated.View
      style={[styles.row, placed]}
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel={folder.name}
      accessibilityValue={{ text: `${slot + 1} of ${count}` }}
      accessibilityHint="Swipe up to move it earlier, or down to move it later"
      // Swiping up on an adjustable element is "increment"; for a list that
      // reads top to bottom, up means earlier.
      accessibilityActions={[
        { name: "increment", label: "Move up" },
        { name: "decrement", label: "Move down" },
      ]}
      onAccessibilityAction={event =>
        onStep(folder.folder_id, event.nativeEvent.actionName === "increment" ? -1 : 1)
      }
    >
      <View
        style={[
          styles.rowInner,
          { borderColor: colors.border, backgroundColor: colors.background },
        ]}
      >
        <Text style={[styles.rowText, { color: colors.text }]} numberOfLines={1}>
          {folder.name}
        </Text>
        <GestureDetector gesture={drag}>
          <View style={styles.handle}>
            <IconSymbol
              name="line.3.horizontal"
              size={HANDLE_ICON_SIZE}
              color={colors.textSecondary}
            />
          </View>
        </GestureDetector>
      </View>
    </Animated.View>
  );
}

interface ReorderListProps {
  folders: ConversationFolderRow[];
  ids: string[];
  session: number;
  order: SharedValue<string[]>;
  onDrop: (order: string[]) => void;
  onStep: (folderId: string, delta: -1 | 1) => void;
  styles: Styles;
}

/** The rows, each absolutely placed in a container as tall as all the slots. */
function ReorderList({ folders, ids, session, order, onDrop, onStep, styles }: ReorderListProps) {
  const { theme } = useTheme();
  const byId = useMemo(() => new Map(folders.map(f => [f.folder_id, f])), [folders]);
  const colors = useMemo<RowColors>(
    () => ({
      text: theme.colors.text,
      textSecondary: theme.colors.textSecondary,
      border: theme.colors.border,
      background: theme.colors.background,
    }),
    [theme],
  );
  return (
    <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent}>
      <View key={session} style={{ height: Math.max(0, ids.length * ROW_STEP - ROW_GAP) }}>
        {ids.map((id, slot) => {
          const folder = byId.get(id);
          if (!folder) return null;
          return (
            <ReorderRow
              key={id}
              folder={folder}
              slot={slot}
              count={ids.length}
              order={order}
              onDrop={onDrop}
              onStep={onStep}
              styles={styles}
              colors={colors}
            />
          );
        })}
      </View>
    </ScrollView>
  );
}

/**
 * Done and Close. Done saves the live order read at the tap — a row still under
 * another finger has already taken its slot there — and writes nothing when the
 * sheet ends where it began. While a save is in flight the sheet stays, so a
 * failure is reported over the arrangement it failed to store.
 */
function useSaveGuard(
  arranged: () => string[] | null,
  onClose: () => void,
  onSave: (orderedFolderIds: string[]) => Promise<void>,
) {
  const [saving, setSaving] = useState(false);
  // A ref, not the state: two taps in one frame both read the same state.
  const savingRef = useRef(false);

  const done = useCallback(async () => {
    if (savingRef.current) return;
    const next = arranged();
    if (!next) {
      onClose();
      return;
    }
    savingRef.current = true;
    setSaving(true);
    try {
      await onSave(next);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [arranged, onClose, onSave]);

  const close = useCallback(() => {
    if (!savingRef.current) onClose();
  }, [onClose]);

  return { saving, done, close };
}

export function FolderReorderModal({
  visible,
  folders,
  onClose,
  onSave,
}: {
  visible: boolean;
  folders: ConversationFolderRow[];
  onClose: () => void;
  /** Receives the arranged order once, on Done. The caller closes the sheet. */
  onSave: (orderedFolderIds: string[]) => Promise<void>;
}) {
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const sheet = useReorderSession(visible, folders);
  const { step, arranged } = useReorderActions(sheet.order, sheet.baseline, sheet.drop);
  const { saving, done, close } = useSaveGuard(arranged, onClose, onSave);

  return (
    <AppModal visible={visible} onClose={close} title="Reorder folders">
      <GestureHandlerRootView style={styles.root}>
        <Text style={[styles.hint, { color: theme.colors.textSecondary }]}>
          Drag a folder by its handle to move it.
        </Text>
        <ReorderList
          folders={folders}
          ids={sheet.ids}
          session={sheet.session}
          order={sheet.order}
          onDrop={sheet.drop}
          onStep={step}
          styles={styles}
        />
        <View style={styles.footer}>
          <Pressable
            style={[
              styles.cta,
              { backgroundColor: theme.colors.primary },
              saving && styles.ctaDisabled,
            ]}
            disabled={saving}
            onPress={() => void done()}
          >
            <Text style={styles.ctaText}>Done</Text>
          </Pressable>
        </View>
      </GestureHandlerRootView>
    </AppModal>
  );
}
