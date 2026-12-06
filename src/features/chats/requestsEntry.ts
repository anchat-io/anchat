/**
 * How the requests show on the Chats and Friends screens.
 *
 * The request sections used to sit at the top of both lists. They are one
 * compact row now ("Requests", the counts on its detail line) and a badge on the plus button; the full
 * lists live on /message-requests. Everything the two entry points SAY lives
 * here, pure, so the row and the badge cannot disagree and a spec holds the
 * words and the rules instead of a reading of two screens.
 *
 * Two different facts, kept apart: `received` is what waits for the user's
 * answer (direct requests, group invitations, join requests for a group they
 * own); `sent` is what the user is waiting for. The badge counts the first
 * only, because only that is a thing to do; the row carries both.
 *
 * Change-1102: the row is on Chats only, can be closed, and both it and the
 * badge count only the received requests the user has not yet seen
 * (`requestsEntryOf`).
 */

import type { ActionItem } from "@/ui/UniversalActionButton/types";

export interface RequestCounts {
  /** Requests waiting for the user's answer (`totalPendingCount` of the hook). */
  received: number;
  /** Requests the user sent and nobody has answered (`pendingSentCount`). */
  sent: number;
}

/** The two counts, from the shape `useMessageRequestsContext()` returns. */
export function requestCountsOf(state: {
  totalPendingCount: number;
  pendingSentCount: number;
}): RequestCounts {
  return { received: state.totalPendingCount, sent: state.pendingSentCount };
}

/**
 * What the two entry points draw, from the received requests and the set the
 * user has seen. The ONE place that answers it: the plus button's
 * badge reads `unseen`, the Chats row reads `showsRow`, so the two cannot count
 * differently.
 *
 * `receivedKeys` are the keys of the requests waiting for the user's answer
 * (`@/shared/requestKeys`); `seenKeys` the set recorded when the Requests page
 * was last opened or the row last closed (`requests_seen`). A request is unseen
 * when its key is NOT in the set: identity, never a time, so no clock can lie.
 *
 * The row is drawn on the unfiltered list only (a folder holds the chats filed
 * into it, and a request is not one: the rule set for the old banner)
 * and only while an unseen received request exists. So after a close it stays
 * away until a request arrives that the set does not hold, and sent requests
 * alone never draw it: they are not waiting for the user, and the plus menu's
 * "Requests" entry and the page reach them. The row's own counts still say the
 * full received and sent numbers when it is drawn.
 */
export function requestsEntryOf(input: {
  receivedKeys: readonly string[];
  seenKeys: ReadonlySet<string>;
  /**
   * The keys the row was closed over (`requests_dismissed`). Two facts: "seen" clears the badge, and only the X hides the row.
   */
  dismissedKeys: ReadonlySet<string>;
  inFolder: boolean;
  /**
   * A whole listing of the account's records committed on this device. Before it
   * the row's close, the account's `requests-closed` record, is not known here: nothing is drawn
   * (no row, no badge), so a device linked later never flashes a row the account closed.
   */
  recordsListed: boolean;
}): { unseen: number; showsRow: boolean } {
  if (!input.recordsListed) return { unseen: 0, showsRow: false };
  let unseen = 0;
  let undismissed = 0;
  for (const key of input.receivedKeys) {
    if (!input.seenKeys.has(key)) unseen += 1;
    if (!input.dismissedKeys.has(key)) undismissed += 1;
  }
  return { unseen, showsRow: !input.inFolder && undismissed > 0 };
}

/**
 * Whether the recorded set is exactly the received requests listed now. The
 * Requests page records the set while it is open, so a request that arrives or is
 * answered under the user's eyes is seen, and an answered request's stale key is
 * dropped (a later invitation to the same group is then a new request).
 */
export function requestsSeenIsCurrent(
  receivedKeys: readonly string[],
  seenKeys: ReadonlySet<string>,
): boolean {
  const received = new Set(receivedKeys);
  if (received.size !== seenKeys.size) return false;
  for (const key of received) if (!seenKeys.has(key)) return false;
  return true;
}

/**
 * "Requests", with no count: the detail line under it already says how many of each
 * (the same number twice in one row).
 */
export function requestsRowTitle(_counts: RequestCounts): string {
  return "Requests";
}

/** "3 received · 2 sent"; a half that is empty is left out, never written as 0. */
export function requestsRowDetail(counts: RequestCounts): string {
  const parts: string[] = [];
  if (counts.received > 0) parts.push(`${counts.received} received`);
  if (counts.sent > 0) parts.push(`${counts.sent} sent`);
  return parts.join(" · ");
}

/**
 * The plus menu's "Requests" entry, with the received requests the user has not
 * seen as its badge (the plus button wears the sum of its entries' badges).
 * Offered on Chats and Friends even at zero: the sent requests are only
 * reachable through it and the page, and an entry that appears and vanishes with
 * the count would move the others under the user's thumb.
 */
export function requestsAction(unseen: number, open: () => void): ActionItem {
  return {
    id: "requests",
    label: "Requests",
    icon: "envelope.badge",
    badge: unseen,
    onPress: open,
  };
}
