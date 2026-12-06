/**
 * When the app asks the server to re-read its store lines: on foreground, only while the account holds a line of this store, and
 * at most every 10 minutes. Pure.
 */

/** The client contract: "at most every 10 minutes". */
export const STORE_REFRESH_MIN_INTERVAL_MS = 10 * 60 * 1000;

/** Whether a foreground at `nowMs` should refresh, given the last refresh. */
export function refreshDue(holdsStoreLine: boolean, lastMs: number | null, nowMs: number): boolean {
  if (!holdsStoreLine) return false;
  return lastMs === null || nowMs - lastMs >= STORE_REFRESH_MIN_INTERVAL_MS;
}
