/**
 * What the welcome sheet says, pure so a spec can hold the words.
 * The same on both platforms: nothing here, or in the sheet, branches on the OS.
 */
import { formatUserError, trialDeviceUsed } from "@/shared/errorMessages";
import { getTierDisplayName } from "../helpers";
import { tierPerks, type TierPerk } from "../tierPerks";
import type { PendingWelcome } from "./pendingWelcome";

export const WELCOME_DISMISS_LABEL = "Got it";

const DEVICE_USED_TITLE = "Welcome trial";

export interface PerkSection {
  heading: string;
  perks: TierPerk[];
}

export interface WelcomeCopy {
  title: string;
  /** The tier the badge names, or null: the device-used notice has no badge. */
  badgeTier: "PREMIUM" | "VIP" | null;
  body: string | null;
  /** The privacy features first, then the rest; a section with nothing in it is left out. */
  sections: PerkSection[];
}

/**
 * What `tier` unlocks, in the sheet's sections: the privacy features first, then
 * the rest; a section with nothing in it is left out. Shared with the store
 * builds' free-trial welcome, which shows the same sheet.
 */
export function perkSections(tier: "PREMIUM" | "VIP"): PerkSection[] {
  const name = getTierDisplayName(tier);
  const perks = tierPerks(tier);
  return [
    { heading: "Privacy", perks: perks.filter(p => p.group === "privacy") },
    { heading: `${name} also unlocks`, perks: perks.filter(p => p.group === "more") },
  ].filter(section => section.perks.length > 0);
}

export function welcomeCopy(welcome: PendingWelcome): WelcomeCopy {
  if (welcome.kind === "device_used") {
    return {
      title: DEVICE_USED_TITLE,
      badgeTier: null,
      body: formatUserError(trialDeviceUsed),
      sections: [],
    };
  }
  const name = getTierDisplayName(welcome.tier);
  const unit = welcome.days === 1 ? "day" : "days";
  return {
    title: `${name} free for ${welcome.days} ${unit}`,
    badgeTier: welcome.tier,
    body: null,
    sections: perkSections(welcome.tier),
  };
}
