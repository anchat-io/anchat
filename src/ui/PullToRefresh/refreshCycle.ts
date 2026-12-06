/**
 * The life of a refresh the iOS dial starts, kept out of the component so a
 * spec can drive it without rendering.
 *
 * A pull past the threshold holds the dial and calls the screen's `onRefresh`.
 * The dial must come back whatever the screen does with its `refreshing` prop:
 * a handler that sets it true and false in one go (an instant refresh) leaves
 * the prop unchanged after React batches the two updates, so waiting for the
 * prop to go false would hold the dial for good. The pull therefore owns the
 * end of the refresh it started: once `onRefresh` settles, resolved or thrown,
 * the dial is released, unless the screen still reports a refresh in progress,
 * in which case the prop going false releases it as before.
 */

/** The shortest time the turning spinner shows, so an instant refresh reads as done, not as a flicker. */
export const MIN_REFRESH_SHOW_MS = 300;

export interface OwnedRefresh {
  /** The screen's handler. */
  onRefresh: () => void | Promise<void>;
  /** Whether the screen's `refreshing` prop is true right now (the latest value, not a render's). */
  parentRefreshing: () => boolean;
  /** Releases the dial: clears the hold and settles the pull to rest. */
  release: () => void;
  /** Told when `onRefresh` throws or rejects; the dial is released all the same. */
  onError?: (err: unknown) => void;
  minShowMs?: number;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * Runs a refresh the pull started and releases the dial when it ends.
 * Resolves once the dial was released, or handed back to the screen's prop.
 */
export async function runOwnedRefresh({
  onRefresh,
  parentRefreshing,
  release,
  onError,
  minShowMs = MIN_REFRESH_SHOW_MS,
  now = Date.now,
  wait = sleep,
}: OwnedRefresh): Promise<void> {
  const started = now();
  try {
    await onRefresh();
  } catch (err) {
    onError?.(err);
  } finally {
    const left = minShowMs - (now() - started);
    if (left > 0) await wait(left);
    if (!parentRefreshing()) release();
  }
}

/**
 * What the dial does when the screen's `refreshing` prop changes: `"release"`
 * when the prop is false and the dial is still held, `"hold"` when the prop is
 * true and the dial is not (a refresh started elsewhere), otherwise nothing.
 */
export function followParent(refreshing: boolean, held: boolean): "release" | "hold" | null {
  if (!refreshing && held) return "release";
  if (refreshing && !held) return "hold";
  return null;
}
