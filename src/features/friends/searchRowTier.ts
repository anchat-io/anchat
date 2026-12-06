/**
 * What the Add-friend search row says about the account a lookup found
 * (the one exception to the tier
 * rule, for an explicit lookup's one answer).
 *
 * Three states, never two (an unknown tier is not FREE):
 *  - tier known, this account may start a chat with it: the badge, and the row
 *    is selectable;
 *  - tier known, this account may not (`canSendContactRequestTo`): the badge, the
 *    row refused BEFORE anything is queued, with the reason as text;
 *  - tier not known (the lookup could not read it, or this account's own tier is
 *    not resolved yet): no badge, nothing refused ahead of time.
 *
 * No server judges the rule (it never learns who asks whom). The row
 * is the first refusal, not the only one: `requestDm` judges the same rule for every
 * ask through an intro door (the profile and compose path too), and refuses an
 * unknown tier by name (`DM_REQUEST_TIER_UNKNOWN`) instead of queueing a guess.
 */
import { canSendContactRequestTo } from "@/features/subscription/gates";
import type { Tier } from "@/features/subscription/types";
import { contactTierRefusalText } from "@/shared/errorMessages";

export interface SearchRowTier {
  /** The badge to draw; null when the tier is not known. */
  badge: Tier | null;
  /** Why the row cannot be selected; null when it can. */
  refusal: string | null;
}

/**
 * @param myTier    this account's tier, null until it has been resolved
 * @param theirTier the found account's tier from the lookup's answer; null = the
 *                  server could not read it; undefined = no answer for this row
 * @param initiates false for a list of already-accepted friends (a group's
 *                  add-member picker): adding a friend is not starting a chat
 */
export function searchRowTier(
  myTier: Tier | null,
  theirTier: Tier | null | undefined,
  initiates: boolean,
): SearchRowTier {
  const badge = theirTier ?? null;
  if (!initiates || badge === null || myTier === null) return { badge, refusal: null };
  if (canSendContactRequestTo(myTier, badge)) return { badge, refusal: null };
  return { badge, refusal: contactTierRefusalText(myTier, badge) };
}
