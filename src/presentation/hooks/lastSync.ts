/**
 * The last sync (ST-2): the newest `last_synced_at` of this account's sync
 * topics, and how the status drawer says it. Pure, so a spec holds the rule.
 *
 * Absent stays absent: no topic has synced yet is `null` ("Not synced yet"), never a time
 * of 0 or "just now".
 */

/** The newest sync time of the topics, in ms since the epoch, or `null` when none has synced. */
export function lastSyncOf(topics: readonly { last_synced_at: string | null }[]): number | null {
  let newest: number | null = null;
  for (const t of topics) {
    if (t.last_synced_at === null) continue;
    const at = Date.parse(t.last_synced_at);
    if (Number.isNaN(at)) {
      throw new Error(`lastSyncOf: last_synced_at is not a time: ${t.last_synced_at}`);
    }
    if (newest === null || at > newest) newest = at;
  }
  return newest;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "Last sync: just now" and the rest, for a known time; `null` → "Not synced yet". */
export function lastSyncLabel(at: number | null, now: number): string {
  if (at === null) return "Not synced yet";
  const ago = Math.max(0, now - at);
  if (ago < MINUTE) return "Last sync: just now";
  if (ago < HOUR) return `Last sync: ${Math.floor(ago / MINUTE)} min ago`;
  if (ago < DAY) {
    const h = Math.floor(ago / HOUR);
    return `Last sync: ${h} ${h === 1 ? "hour" : "hours"} ago`;
  }
  const d = Math.floor(ago / DAY);
  return `Last sync: ${d} ${d === 1 ? "day" : "days"} ago`;
}
