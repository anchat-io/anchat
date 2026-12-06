/**
 * `SheetModal`'s decisions, apart from its view.
 */

/**
 * Who runs `onClosed` once the exit animation is over.
 *
 * Normally the Modal is still presented at that moment, and `useAfterModalDismiss`
 * waits for its dismissal (iOS's `onDismiss`; Android's next tick). But while the
 * app lock is up, `LockAwareModal` has ALREADY hidden the Modal: iOS reported that
 * dismissal when the lock engaged, with nothing waiting, and will not report it
 * again, so a callback handed to it then would never run. The Modal is not on
 * screen, so nothing can be drawn under it: `onClosed` runs now.
 */
export function handOverClosed(
  appLocked: boolean,
  closed: () => void,
  afterModalDismiss: (work: () => void) => void,
): void {
  if (appLocked) closed();
  else afterModalDismiss(closed);
}

export interface DragThresholds {
  dismissDistance: number;
  flingVelocity: number;
}

/** A released drag asks to close: far enough down, or flung down fast enough. */
export function dragAsksToClose(
  translationY: number,
  velocityY: number,
  thresholds: DragThresholds,
): boolean {
  "worklet";
  return translationY > thresholds.dismissDistance || velocityY > thresholds.flingVelocity;
}

/**
 * Where the card sits while a finger drags it. Under reduced motion it does not
 * travel: it stays in place and only the release decides.
 */
export function dragTravel(translationY: number, reduced: boolean): number {
  "worklet";
  return reduced ? 0 : Math.max(0, translationY);
}
