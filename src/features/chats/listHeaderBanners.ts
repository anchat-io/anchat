/**
 * Which banners sit above the chat list, per view.
 *
 * Pure, and separate from ChatsScreen, so the rule "this banner belongs to All"
 * is stated once and held by a spec instead of by a reading of the screen.
 * (The requests row is in `requestsEntry.ts`.)
 *
 * A folder holds the chats filed into it. A banner that is about the account
 * (the subscription's grace period) is not part of any folder, and showing it on
 * top of every folder put the same banner in front of each view. `inFolder` is
 * true when a folder is the view being looked at.
 *
 * Only the grace banner is left: "ends soon" is informational and
 * lives in the plus button's Notices; an expired subscription needs action now.
 */
import type { SubscriptionState } from "@/features/subscription/types";

export function showsExpiryBanner(input: { state: SubscriptionState; inFolder: boolean }): boolean {
  return !input.inFolder && input.state === "GRACE";
}
