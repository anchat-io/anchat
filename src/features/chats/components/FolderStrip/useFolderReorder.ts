/**
 * The state behind FolderReorderModal: where each row sits while a
 * finger moves it, and the order the sheet is working on.
 *
 * `order` (a shared value, UI thread) is the truth — every drag and step writes
 * it, and Done saves it. `ids` is its React copy, for rendering rows and their
 * positions; it follows drops, steps and deletions.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Gesture } from "react-native-gesture-handler";
import {
  runOnJS,
  runOnUI,
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  type SharedValue,
} from "react-native-reanimated";
import * as Haptics from "expo-haptics";
import type { ConversationFolderRow } from "@/data/repositories/ConversationFolderRepository";
import { moveItem } from "./reorder";
import { ROW_GAP, ROW_HEIGHT } from "./FolderReorderModal.styles";

/** Distance between the tops of two neighbouring rows. */
export const ROW_STEP = ROW_HEIGHT + ROW_GAP;
/** Settles on the slot without overshooting into the neighbour. */
const SETTLE = { damping: 24, stiffness: 260 } as const;
/** How much a picked-up row lifts, so it reads as held. */
const LIFT_SCALE = 1.03;
/** Draws the held row over the rows it passes: zIndex on iOS, elevation on Android. */
const HELD_Z_INDEX = 1;
const HELD_ELEVATION = 6;

const feelPickUp = () => void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
const feelCrossRow = () => void Haptics.selectionAsync();

const sameOrder = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((id, index) => id === b[index]);

/** A held row lifts and draws above the others; a dropped one settles back. */
function useHeldStyle(top: SharedValue<number>, held: SharedValue<boolean>) {
  return useAnimatedStyle(() => ({
    top: top.value,
    zIndex: held.value ? HELD_Z_INDEX : 0,
    elevation: held.value ? HELD_ELEVATION : 0,
    transform: [{ scale: withSpring(held.value ? LIFT_SCALE : 1, SETTLE) }],
  }));
}

/**
 * One row's slot and drag.
 *
 * `top` is placed from the shared order on the reaction's FIRST run as well —
 * without animating — so a row can never keep a slot from before the order it
 * is shown in was set.
 */
export function useRowDrag(
  id: string,
  initialSlot: number,
  order: SharedValue<string[]>,
  onDrop: (order: string[]) => void,
) {
  const top = useSharedValue(initialSlot * ROW_STEP);
  const startTop = useSharedValue(0);
  const held = useSharedValue(false);

  useAnimatedReaction(
    () => order.value.indexOf(id),
    (slot, previous) => {
      if (held.value || slot < 0) return;
      top.value = previous === null ? slot * ROW_STEP : withSpring(slot * ROW_STEP, SETTLE);
    },
  );

  const drag = useMemo(
    () =>
      Gesture.Pan()
        // The handle exists only to be dragged, so it takes the touch at once
        // rather than waiting to tell a drag from a scroll.
        .minDistance(0)
        .onStart(() => {
          held.value = true;
          startTop.value = top.value;
          runOnJS(feelPickUp)();
        })
        .onUpdate(event => {
          const from = order.value.indexOf(id);
          // Deleted on another device while held: nothing left to place.
          if (from < 0) return;
          // The live length, not a count captured at render.
          const lowest = (order.value.length - 1) * ROW_STEP;
          top.value = Math.min(lowest, Math.max(0, startTop.value + event.translationY));
          const to = Math.round(top.value / ROW_STEP);
          if (to !== from) {
            order.value = moveItem(order.value, from, to);
            runOnJS(feelCrossRow)();
          }
        })
        .onFinalize(() => {
          if (!held.value) return;
          held.value = false;
          const slot = order.value.indexOf(id);
          // Deleted while held: the row is leaving, and there is no slot to settle on.
          if (slot < 0) return;
          top.value = withSpring(slot * ROW_STEP, SETTLE);
          runOnJS(onDrop)(order.value);
        }),
    [held, id, onDrop, order, startTop, top],
  );
  const placed = useHeldStyle(top, held);

  return { drag, placed };
}

/**
 * A folder deleted while the sheet is open leaves the list instead of a hole.
 * The live order is filtered where it lives, on the UI thread, so a drag in
 * progress keeps its arrangement.
 */
function usePruneDeleted(
  visible: boolean,
  folders: ConversationFolderRow[],
  order: SharedValue<string[]>,
  baseline: { current: string[] },
  setIds: (update: (current: string[]) => string[]) => void,
) {
  useEffect(() => {
    if (!visible) return;
    const present = folders.map(f => f.folder_id);
    const keep = (id: string) => present.includes(id);
    if (baseline.current.every(keep)) return;
    baseline.current = baseline.current.filter(keep);
    runOnUI((still: string[]) => {
      "worklet";
      order.value = order.value.filter(id => still.includes(id));
    })(present);
    setIds(current => current.filter(keep));
  }, [visible, folders, order, baseline, setIds]);
}

/**
 * The sheet's working order.
 *
 * - A fresh copy of the strip each time the sheet OPENS, taken during that
 *   render and under a new `session` key, so the first frame already shows the
 *   strip — never the arrangement a closed sheet left behind. Not re-copied
 *   while it stays open: a sync apply landing mid-drag must not snap it back.
 * - `baseline` is the order the sheet opened with, so Done on a sheet that ends
 *   where it began writes nothing — and cannot overwrite a reorder made on
 *   another device while it was open.
 */
export function useReorderSession(visible: boolean, folders: ConversationFolderRow[]) {
  const [shown, setShown] = useState(false);
  const [opening, setOpening] = useState({ session: 0, ids: [] as string[] });
  const [ids, setIds] = useState<string[]>([]);
  const order = useSharedValue<string[]>([]);
  const baseline = useRef<string[]>([]);

  // Adjusting state for a prop change during render: the rows of this very
  // commit are the new opening's, not last time's.
  if (visible !== shown) {
    setShown(visible);
    if (visible) {
      const initial = folders.map(f => f.folder_id);
      setOpening(o => ({ session: o.session + 1, ids: initial }));
      setIds(initial);
    }
  }

  // Layout, not passive: the rows' reactions start in passive effects and read
  // `order` on their first run, so it must already hold this opening's order.
  useLayoutEffect(() => {
    order.value = opening.ids;
    baseline.current = opening.ids;
  }, [opening, order]);

  usePruneDeleted(visible, folders, order, baseline, setIds);

  // Only ids React still shows: a drop sent before a deletion reached the UI
  // thread must not bring the deleted folder's slot back.
  const drop = useCallback((next: string[]) => {
    setIds(current => {
      const shownNext = next.filter(id => current.includes(id));
      return sameOrder(current, shownNext) ? current : shownNext;
    });
  }, []);

  return { ids, session: opening.session, order, drop, baseline };
}

/**
 * The accessibility path (one row earlier or later, through the same rule as a
 * drag) and the order Done saves — both read from the live order.
 */
export function useReorderActions(
  order: SharedValue<string[]>,
  baseline: { current: string[] },
  drop: (next: string[]) => void,
) {
  const step = useCallback(
    (folderId: string, delta: -1 | 1) => {
      const current = order.value;
      const from = current.indexOf(folderId);
      const next = moveItem(current, from, from + delta);
      // At either end there is nothing to move, so nothing happens.
      if (sameOrder(current, next)) return;
      order.value = next;
      drop(next);
      feelCrossRow();
    },
    [drop, order],
  );

  /** The order to save, or null when the sheet ends where it began. */
  const arranged = useCallback((): string[] | null => {
    const now = order.value;
    return sameOrder(now, baseline.current) ? null : now;
  }, [baseline, order]);

  return { step, arranged };
}
