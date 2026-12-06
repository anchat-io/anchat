/**
 * The words for a redeemed gift code — pure, no I/O.
 */

import { getTierDisplayName } from "./helpers";

const PERIOD_WORDS = { "1mo": "1 month", "6mo": "6 months", "1yr": "1 year" } as const;

/** "VIP for 6 months is yours." — what the server granted, as the server said it. */
export function giftGrantedText(
  tier: "PREMIUM" | "VIP",
  period: keyof typeof PERIOD_WORDS,
): string {
  return `${getTierDisplayName(tier)} for ${PERIOD_WORDS[period]} is yours.`;
}

/** This account redeemed the code before: nothing new is claimed. */
export const GIFT_ALREADY_YOURS_TEXT = "This gift code is already on your account.";
