/**
 * The badge on the plus button.
 *
 * Pure, so the rule is held by a spec: the button wears the sum of what its
 * CURRENT actions have waiting, and nothing at all for zero. It is the sum of
 * the screen's actions, not a count passed in beside them, so a badge can never
 * be drawn on a screen whose menu does not offer what the badge counts.
 */

import type { ActionItem } from "./types";

/** The most the badge has room for. */
const ACTION_BADGE_MAX = 99;

/** The text of one count, or `null` for none: zero is no badge, not a "0". */
export function badgeText(count: number | undefined): string | null {
  if (count === undefined || count <= 0) return null;
  return count > ACTION_BADGE_MAX ? `${ACTION_BADGE_MAX}+` : String(count);
}

/** The plus button's badge for the actions it offers now. */
export function actionsBadgeText(actions: readonly ActionItem[]): string | null {
  return badgeText(actions.reduce((sum, a) => sum + Math.max(0, a.badge ?? 0), 0));
}
