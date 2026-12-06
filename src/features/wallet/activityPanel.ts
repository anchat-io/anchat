/**
 * What the Recent Activity block of a chain or token page shows — one rule for
 * both screens.
 *
 * "The read failed" and "there is nothing to read" are two facts and never share
 * a representation: a failed activity RPC used to land in the same "No activity
 * yet" as a wallet that never moved. Rows win over everything (a cached list with
 * a refresh that failed still has its rows); with none, a read in flight is
 * loading, a failed one is an error with Retry, a read held by the paused relay
 * budget (relayPause.ts) is "paused" — said with its end, no Retry before it —
 * and only a settled read that returned nothing is empty.
 *
 * Pure — tested in tests/specs/activity-panel.test.ts.
 */

export type ActivityPanelState = "rows" | "loading" | "paused" | "error" | "empty";

export function activityPanelState(read: {
  rowCount: number;
  loading: boolean;
  error: string | null;
  /** The relay budget's pause end (ms) while it lasts, else null. */
  pausedUntil: number | null;
}): ActivityPanelState {
  if (read.rowCount > 0) return "rows";
  if (read.loading) return "loading";
  if (read.pausedUntil !== null) return "paused";
  if (read.error !== null) return "error";
  return "empty";
}
