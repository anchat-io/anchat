/**
 * Where a dragged row lands.
 *
 * A worklet as well as a plain function: the reorder sheet recomputes the live
 * order on the UI thread every time the finger crosses a row, and the same
 * function is what the tests hold to — there is no second copy of the rule for
 * the gesture to drift from.
 *
 * A drop past either end lands at that end rather than being refused: the finger
 * can always travel further than the list is long.
 */
export function moveItem<T>(order: readonly T[], from: number, to: number): T[] {
  "worklet";
  const next = order.slice();
  if (from < 0 || from >= next.length) return next;
  const target = Math.max(0, Math.min(next.length - 1, to));
  const [item] = next.splice(from, 1);
  next.splice(target, 0, item);
  return next;
}
