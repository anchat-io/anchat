/**
 * What the wrong-recovery-words warning says: that someone
 * tried, how many times the server counted, and WHEN the newest attempt
 * happened — in the reader's own time, from the server's time of the event,
 * never from when this device heard of it. A device approved days later must
 * not read an old attempt as one made just now.
 */

import { formatWhen } from "./time";

export function failedUnlockMessage(failure: { count: number | null; at: string | null }): string {
  const headline =
    failure.count == null
      ? "Someone tried to open your recovery words with the wrong words."
      : `Someone tried to open your recovery words ${failure.count} ${
          failure.count === 1 ? "time" : "times"
        }.`;
  const atMs = failure.at === null ? Number.NaN : new Date(failure.at).getTime();
  // A time that is absent or unreadable is left out, not drawn as "Invalid Date".
  return Number.isNaN(atMs) ? headline : `${headline} The latest was ${formatWhen(atMs)}.`;
}
