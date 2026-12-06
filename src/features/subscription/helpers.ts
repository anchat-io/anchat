/**
 * Subscription display helpers — pure, no I/O.
 *
 * Single source for turning a `Tier` into its user-facing label, replacing the
 * inline `tierLabel()` copies previously duplicated across PremiumSection,
 * ProfileHero and UserProfileScreen.
 */

import type { Tier } from "./types";

/** User-facing tier name: "VIP" | "Premium" | "Free". */
export function getTierDisplayName(tier: Tier): string {
  if (tier === "VIP") return "VIP";
  if (tier === "PREMIUM") return "Premium";
  return "Free";
}
