/**
 * How an activity row says where a transaction stands — one rule for every
 * screen that lists activity.
 *
 * `unseen` and `not_sent` are two different facts and never look alike: no
 * trace of a send on the network yet (it may still land), and proven never to
 * land (txFinality.ts). A send that did not go out is not shown as one that
 * did — its amount is struck through.
 *
 * Pure — tested in tests/specs/activity-status.test.ts.
 */
import type { ActivityItem } from "./hooks/useSolanaActivity";

interface ActivityStatusView {
  label: string;
  /** Still in flight: the row shows a spinner in place of its icon. */
  busy: boolean;
  /** The row's accent, or null for the direction's own colour. */
  color: string | null;
  /** The amount did not move. */
  struck: boolean;
}

const AMBER = "#f59e0b";
const GREY = "#9CA3AF";

export function activityStatusView(status: ActivityItem["status"]): ActivityStatusView {
  switch (status) {
    case "pending":
      return { label: "Pending", busy: true, color: AMBER, struck: false };
    case "unseen":
      return { label: "Not seen by the network yet", busy: true, color: AMBER, struck: false };
    case "not_sent":
      return { label: "Not sent", busy: false, color: GREY, struck: true };
    case "failed":
      return { label: "Failed", busy: false, color: GREY, struck: true };
    case "confirmed":
      return { label: "Confirmed", busy: false, color: null, struck: false };
  }
}
