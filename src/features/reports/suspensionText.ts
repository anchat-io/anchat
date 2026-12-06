/**
 * The words a suspended account reads: the chat list's banner
 * and a public group's closed composer. What a suspension stops, and only that:
 * public groups, and new people once the tokens
 * already held are used up. The appeal address is the website's.
 */
import { APPEAL_ADDRESS } from "./reportKinds";

/** "until 3 December 2026", or "until AnChat lifts it" — a date, in the phone's locale, UTC-free. */
export function suspendedUntilText(until: number | null): string {
  if (until === null) return "until AnChat lifts it";
  const date = new Date(until).toLocaleDateString(undefined, {
    day: "numeric",
    month: "long",
    year: "numeric",
  });
  return `until ${date}`;
}

export function suspensionBannerTitle(): string {
  return "Your account is suspended";
}

export function suspensionBannerDetail(until: number | null): string {
  return (
    `Your account is suspended ${suspendedUntilText(until)}. ` +
    "You can read your chats; you cannot send to public groups or reach new people. " +
    `Appeal: ${APPEAL_ADDRESS}`
  );
}

/** The closed composer of a public group. */
export const SUSPENDED_COMPOSER_TEXT =
  "Your account is suspended: you cannot send to public groups.";

/**
 * A request to someone new the suspension holds:
 * on the sent request's card and on the compose screen. It waits on this phone.
 */
export const SUSPENDED_REQUEST_HELD_TEXT =
  "Not sent — your account is suspended. It is sent automatically when the suspension is lifted.";

/** The compose screen of a request, while the account is suspended. */
export const SUSPENDED_REQUEST_COMPOSE_TEXT =
  "Your account is suspended: a request is kept on this phone and sent when the suspension is lifted.";

/** Said the moment a profile change is saved while the account is suspended. */
export const SUSPENDED_PROFILE_SAVED_TITLE = "Saved on this phone";
export const SUSPENDED_PROFILE_SAVED_TEXT =
  "Your account is suspended: this change is published when the suspension ends.";

/**
 * The own profile while suspended: its changes are publishes the
 * suspension holds. `held` = changes made and waiting now.
 */
export function suspendedProfileText(held: boolean): string {
  return held
    ? "Your changes are not published yet: they wait until your suspension ends."
    : "Profile changes wait until your suspension ends.";
}
