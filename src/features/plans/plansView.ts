/**
 * What the Plans screen shows of a tier, in every build.
 * Pure, so the choices are held by a spec.
 *
 * - The Premium | VIP control opens on the tier the person came for (an upgrade
 *   prompt names one), else on VIP for a Premium account (the step up) and on
 *   Premium for anyone else.
 * - Under it, the tier's strongest perks with an icon; "See all features" opens
 *   the rest in place. Every line is `tierPerks`' own, so a perk a gate no longer
 *   gives cannot be shown here (a headline id the tier lacks is simply absent).
 */
import type { PaidTier } from "@/channels/payments";
import { tierPerks, type TierPerk } from "@/features/subscription/tierPerks";
import type { Tier } from "@/features/subscription/types";
import type { IconSymbolName } from "@/ui/IconSymbol";

export function defaultPlanTier(tier: Tier, wanted: PaidTier | null): PaidTier {
  if (wanted) return wanted;
  return tier === "PREMIUM" ? "VIP" : "PREMIUM";
}

/** The perks each tier leads with, in the order shown. */
export const HEADLINE_PERK_IDS: Record<PaidTier, readonly string[]> = {
  VIP: ["spaces", "storage", "file-size", "contact", "ghost-trail"],
  PREMIUM: ["storage", "file-size", "ghost-trail", "public-groups"],
};

const PERK_ICONS: Record<string, IconSymbolName> = {
  spaces: "mic.fill",
  storage: "externaldrive.fill",
  "file-size": "paperclip",
  contact: "bubble.left.fill",
  "ghost-trail": "eye.slash.fill",
  "public-groups": "globe",
};

/** The icon a perk is drawn with; a plain check for the ones without their own. */
export function perkIcon(perk: TierPerk): IconSymbolName {
  return PERK_ICONS[perk.id] ?? "checkmark";
}

/** The tier's perks split into the headline and the rest, each in its own order. */
export function planPerks(tier: PaidTier): { headline: TierPerk[]; rest: TierPerk[] } {
  const all = tierPerks(tier);
  const ids = HEADLINE_PERK_IDS[tier];
  const headline = ids.flatMap(id => all.filter(p => p.id === id));
  return { headline, rest: all.filter(p => !ids.includes(p.id)) };
}
