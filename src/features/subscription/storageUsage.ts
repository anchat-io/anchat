/**
 * What `storage.usage` answers, read — and what the Storage card makes of it.
 *
 * Pure: the hook and the card call these, the specs run them.
 */

interface StorageUsageAnswer {
  /** The caller's bytes not released: exactly what the quota judges. */
  usedBytes: number;
  /**
   * The bytes a "Free up space" of the caller released that are still being
   * removed from the network (a delete for everyone is never counted here).
   * `null` when the server did not say — an older server, or an answer that is
   * not a number. NEVER 0 in its place: "the server says nothing is being
   * removed" and "the server did not say" are two facts.
   */
  releasingBytes: number | null;
  /** When the oldest of those was queued for removal (unix ms); `null` when none is or not said. */
  releasingSinceMs: number | null;
}

const isBytes = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/**
 * Read the answer of `storage.usage`. `null` when it carries no usable
 * `used_bytes` — the caller then has nothing from the server and says so,
 * rather than showing a number it made up.
 */
export function readStorageUsage(answer: unknown): StorageUsageAnswer | null {
  if (typeof answer !== "object" || answer === null) return null;
  const a = answer as {
    used_bytes?: unknown;
    releasing_bytes?: unknown;
    releasing_since_ms?: unknown;
  };
  if (!isBytes(a.used_bytes)) return null;
  return {
    usedBytes: a.used_bytes,
    releasingBytes: isBytes(a.releasing_bytes) ? a.releasing_bytes : null,
    releasingSinceMs:
      isBytes(a.releasing_since_ms) && a.releasing_since_ms > 0 ? a.releasing_since_ms : null,
  };
}

/** After this long, a removal still running is said to be taking longer than usual. */
export const REMOVAL_SLOW_AFTER_MS = 10 * 60 * 1000;

/** What the card says about freeing space, and whether it offers the button. */
export interface StorageCardState {
  /** The line under the bar; `null` for none. */
  line:
    | { kind: "sending" | "offline" | "failed" | "slow" | "done" }
    | { kind: "removing"; bytesLeft: number }
    | null;
  /** The "Free up space" button can be pressed: there is something to free. */
  showButton: boolean;
  /**
   * What the card's one place under the bar draws: the line, the button, or
   * the failed line as the retry itself (it says "Try again", so it is the
   * button). With nothing to free the button is still drawn, dimmed and not
   * pressable (`showButton` false), so the card keeps its look. A removal
   * still running yields to the button when there is something new to free:
   * it blocks nothing.
   */
  slot: "line" | "button" | "retry";
}

/**
 * What the Storage card shows. Nothing here is a timer guessing how long a
 * release takes; each line is a fact:
 *
 *   - a "Free up space" in this phone's outbox, not yet acknowledged: it is
 *     being sent ("sending"), or waits for the network ("offline");
 *   - refused for good: said ("failed"), and the button is back;
 *   - acknowledged: the server freed the space in its own commit, and the bar
 *     already shows it; what it still removes from the network is said with how
 *     much is left ("removing"), or, past REMOVAL_SLOW_AFTER_MS, that it takes
 *     longer than usual and goes on by itself ("slow");
 *   - the removal just ended ("done"), for a moment the card decides.
 *
 * The button depends only on what is used and on a clear not already on its
 * way: a removal still running on the network blocks nothing. An unknown
 * `releasingBytes` (`null`) claims nothing.
 */
export function storageCardState(input: {
  usedBytes: number;
  clearQueued: boolean;
  online: boolean;
  clearFailed: boolean;
  releasingBytes: number | null;
  releasingSinceMs: number | null;
  nowMs: number;
  justFinished: boolean;
}): StorageCardState {
  const showButton = input.usedBytes > 0 && !input.clearQueued;
  if (input.clearQueued) {
    return { line: { kind: input.online ? "sending" : "offline" }, showButton, slot: "line" };
  }
  if (input.releasingBytes !== null && input.releasingBytes > 0) {
    const slow =
      input.releasingSinceMs !== null &&
      input.nowMs - input.releasingSinceMs > REMOVAL_SLOW_AFTER_MS;
    return {
      line: slow ? { kind: "slow" } : { kind: "removing", bytesLeft: input.releasingBytes },
      showButton,
      slot: showButton ? "button" : "line",
    };
  }
  // Refused, with something to free: said, and the line is the retry. With
  // nothing left to free (freed by another road since), there is nothing to retry.
  if (input.clearFailed) {
    return showButton
      ? { line: { kind: "failed" }, showButton, slot: "retry" }
      : { line: null, showButton, slot: "button" };
  }
  if (input.justFinished) return { line: { kind: "done" }, showButton, slot: "line" };
  return { line: null, showButton, slot: "button" };
}

/**
 * The status line's words, each short enough for one line: what a "Free up
 * space" is doing (StorageCardState.line). `bytes` formats the bytes left.
 */
export function storageStatusText(
  line: NonNullable<StorageCardState["line"]>,
  bytes: (n: number) => string,
): string {
  switch (line.kind) {
    case "sending":
      return "Freeing up space…";
    case "offline":
      return "Will free up space when you're online.";
    case "failed":
      return "Couldn't free up space. Try again.";
    case "removing":
      return `Removing files from the network… ${bytes(line.bytesLeft)} left`;
    case "slow":
      return "Still removing files. This continues on its own.";
    case "done":
      return "Space freed. Your files are off the network.";
  }
}
