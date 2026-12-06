/**
 * What `storage.usage` answers, read — and what the Storage card makes of it.
 *
 * Pure: the hook and the card call these, the specs run them.
 */

interface StorageUsageAnswer {
  /** The caller's bytes still pinned on the network (the quota's numerator). */
  usedBytes: number;
  /**
   * Of those, the bytes a "Free up space" has marked and the storage network
   * has not released yet. `null` when the server did not say — an older server,
   * or an answer that is not a number. NEVER 0 in its place: "the server says
   * nothing is being released" and "the server did not say" are two facts, and
   * a card that reads the second as the first hands the button back while the
   * release is running.
   */
  releasingBytes: number | null;
}

const isBytes = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/**
 * Read the answer of `storage.usage`. `null` when it carries no usable
 * `used_bytes` — the caller then has nothing from the server and says so,
 * rather than showing a number it made up.
 */
export function readStorageUsage(answer: unknown): StorageUsageAnswer | null {
  if (typeof answer !== "object" || answer === null) return null;
  const a = answer as { used_bytes?: unknown; releasing_bytes?: unknown };
  if (!isBytes(a.used_bytes)) return null;
  return {
    usedBytes: a.used_bytes,
    releasingBytes: isBytes(a.releasing_bytes) ? a.releasing_bytes : null,
  };
}

interface FreeingUpSpace {
  /** The card is "freeing up space in the background": no button. */
  freeing: boolean;
  /** Bytes still being released, when the server has said so; else `null`. */
  bytesLeft: number | null;
}

/**
 * Whether the card says "Freeing up space in the background…" or offers the
 * button. Two facts make it true, and either alone is enough:
 *
 *   - `clearQueued`: a "Free up space" is in this phone's outbox, not yet
 *     acknowledged by the server — nothing has been marked yet, so the server
 *     cannot report it;
 *   - `releasingBytes > 0`: the server holds marked bytes it has not released.
 *
 * Neither is a timer: the card goes back to the button when the outbox row is
 * settled AND the server reports nothing left, and not before. An unknown
 * `releasingBytes` (`null`) claims nothing.
 */
export function freeingUpSpace(input: {
  clearQueued: boolean;
  releasingBytes: number | null;
}): FreeingUpSpace {
  const serverBytes =
    input.releasingBytes !== null && input.releasingBytes > 0 ? input.releasingBytes : null;
  return { freeing: input.clearQueued || serverBytes !== null, bytesLeft: serverBytes };
}
