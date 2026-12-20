/**
 * What a tier unlocks, for the trial welcome — pure, no I/O.
 *
 * Every line is DERIVED from a fact that already decides the thing: a gate in
 * gates.ts, or a figure in constants.ts. A perk is listed when the tier has what
 * FREE has not (a gate that is open for it and shut for FREE; a limit that is
 * higher, or lifted). So the copy cannot promise what a gate refuses, and a gate
 * that changes changes the list with no edit here.
 *
 * Not listed on purpose: call blocking (open to every tier, so it
 * unlocks nothing), and everything FREE has as well.
 */

import {
  GROUP_MEMBER_LIMIT,
  MAX_FILE_BYTES,
  PRIVATE_GROUP_LIMIT,
  PRIVATE_GROUP_MAX_MEMBERS,
  PUBLIC_GROUP_MAX_MEMBERS,
  PUBLIC_GROUP_MAX_ROOMS,
  PUBLIC_GROUPS_OWNED_LIMIT,
  SPACE_HOST_LIMITS,
  STORAGE_QUOTA_BYTES,
} from "./constants";
import { GROUP_CALL_MAX_SEATS } from "@/calling/mesh/groupCallWire";
import {
  canAddToCall,
  canBeGroupAdmin,
  canCreatePublicGroup,
  canEditUsername,
  canHostSpace,
  canSendContactRequestTo,
  canUseFolders,
  canUseGhostTrail,
  canUseInviteOnly,
  canUseScreenshotBlock,
  canUseTouchReveal,
  canUseVoiceMask,
  canUseWalletChain,
  canUseWalletCloak,
} from "./gates";
import type { Tier } from "./types";

const BYTES_PER_MB = 1024 * 1024;
const MB_PER_GB = 1024;

/**
 * The privacy features are listed first, under their own heading (on
 * a phone, at the end of the list they sat below the sheet's fold and were
 * never seen). Names only, so the list fits the sheet; what each
 * one does is its Settings info (PremiumSection).
 */
export type PerkGroup = "privacy" | "more";

export interface TierPerk {
  /** Stable name, for a spec and a log; never shown. */
  id: string;
  group: PerkGroup;
  line: string;
}

interface FlagPerk {
  id: string;
  gate: (tier: Tier) => boolean;
  /** The line, or the line for the tier when its figure differs by tier. */
  line: string | ((tier: Tier) => string);
}

/** The privacy features a tier can turn on, in the order the welcome lists them. */
const PRIVACY_PERKS: readonly FlagPerk[] = [
  {
    id: "ghost-trail",
    gate: canUseGhostTrail,
    line: "Ghost Trail",
  },
  {
    id: "invite-only",
    gate: canUseInviteOnly,
    line: "Invite Only",
  },
  {
    id: "screenshot-block",
    gate: canUseScreenshotBlock,
    line: "Screenshot Block",
  },
  {
    id: "touch-reveal",
    gate: canUseTouchReveal,
    line: "Touch Reveal",
  },
  {
    id: "voice-mask",
    gate: canUseVoiceMask,
    line: "Voice Mask",
  },
  {
    id: "wallet-cloak",
    gate: canUseWalletCloak,
    line: "Wallet Cloak",
  },
];

/** Things a tier can DO. */
const FLAG_PERKS: readonly FlagPerk[] = [
  {
    id: "public-groups",
    gate: canCreatePublicGroup,
    line: tier =>
      `Create up to ${PUBLIC_GROUPS_OWNED_LIMIT[tier]} public groups, with up to ${PUBLIC_GROUP_MAX_ROOMS} rooms each`,
  },
  { id: "group-admin", gate: canBeGroupAdmin, line: "Make members admins of your groups" },
  {
    id: "group-calls",
    gate: canAddToCall,
    line: `Group calls with up to ${GROUP_CALL_MAX_SEATS} people who are all each other's contacts`,
  },
  { id: "username", gate: canEditUsername, line: "Change your username" },
  { id: "folders", gate: canUseFolders, line: "Organise your chats in folders" },
  // Free has the Solana wallet; the paid tiers' gain is the other networks.
  {
    id: "wallet",
    gate: tier => canUseWalletChain(tier, "ethereum"),
    line: "More networks in your wallet",
  },
];

function formatSize(megabytes: number): string {
  return megabytes >= MB_PER_GB ? `${megabytes / MB_PER_GB} GB` : `${megabytes} MB`;
}

const sizeLabel = (bytes: number) => formatSize(bytes / BYTES_PER_MB);

/** `null` is unlimited, which beats any number. */
function exceeds(value: number | null, base: number | null): boolean {
  if (value === null) return base !== null;
  return base !== null && value > base;
}

interface LimitPerk {
  id: string;
  value: (tier: Tier) => number | null;
  line: (value: number | null) => string;
}

/** Things a tier has MORE of. */
const LIMIT_PERKS: readonly LimitPerk[] = [
  {
    id: "file-size",
    value: t => MAX_FILE_BYTES[t],
    line: v => {
      if (v === null) throw new Error("file size: a tier has no unlimited file size");
      return `Send files up to ${sizeLabel(v)}`;
    },
  },
  {
    id: "storage",
    value: t => STORAGE_QUOTA_BYTES[t],
    line: v => (v === null ? "Unlimited network storage" : `${sizeLabel(v)} of network storage`),
  },
  {
    id: "private-groups",
    value: t => PRIVATE_GROUP_LIMIT[t],
    line: () => "As many private groups as you like",
  },
  {
    id: "group-size",
    value: t => GROUP_MEMBER_LIMIT[t],
    // The plan lifts its own cap; the group's kind still has one.
    line: () =>
      `Groups of up to ${PUBLIC_GROUP_MAX_MEMBERS} members (${PRIVATE_GROUP_MAX_MEMBERS} in a private group)`,
  },
];

const unlocked = (perks: readonly FlagPerk[], tier: Tier, group: PerkGroup): TierPerk[] =>
  perks
    .filter(p => p.gate(tier) && !p.gate("FREE"))
    .map(p => ({ id: p.id, group, line: typeof p.line === "function" ? p.line(tier) : p.line }));

/**
 * What `tier` unlocks over FREE, in the order the welcome lists it: the privacy
 * features first, then the rest. FREE unlocks nothing.
 */
export function tierPerks(tier: Tier): TierPerk[] {
  const limits = LIMIT_PERKS.filter(p => exceeds(p.value(tier), p.value("FREE"))).map(p => ({
    id: p.id,
    group: "more" as const,
    line: p.line(p.value(tier)),
  }));
  return [
    ...unlocked(PRIVACY_PERKS, tier, "privacy"),
    ...limits,
    ...contactPerk(tier),
    ...contactShieldPerk(tier),
    ...spacePerk(tier),
    ...unlocked(FLAG_PERKS, tier, "more"),
  ];
}

const ALL_TIERS: readonly Tier[] = ["FREE", "PREMIUM", "VIP"];

/**
 * Who this tier can start a chat with that FREE cannot, as ONE line: "anyone" when the shared rule (contactRequestTiers.json) lets it reach
 * every tier, otherwise the tiers it adds.
 */
function contactPerk(tier: Tier): TierPerk[] {
  const added = ALL_TIERS.filter(
    t => canSendContactRequestTo(tier, t) && !canSendContactRequestTo("FREE", t),
  );
  if (added.length === 0) return [];
  const line = ALL_TIERS.every(t => canSendContactRequestTo(tier, t))
    ? "Start chats with anyone"
    : `Start chats with ${added.map(t => (t === "VIP" ? "VIP" : "Premium")).join(" and ")} members`;
  return [{ id: "contact", group: "more", line }];
}

const TIER_NAME: Record<Tier, string> = { FREE: "Free", PREMIUM: "Premium", VIP: "VIP" };

/**
 * Who cannot start a chat with this tier, and the one way they still become its
 * friend: the friend QR it shows them IN PERSON. The QR crosses the contact
 * rule on purpose: the owner showing the code to someone next to them is
 * consent, the same as reaching out first.
 */
function contactShieldPerk(tier: Tier): TierPerk[] {
  const lower = ALL_TIERS.filter(t => !canSendContactRequestTo(t, tier));
  if (lower.length === 0) return [];
  const who = lower.map(t => TIER_NAME[t]).join(" and ");
  return [
    {
      id: "contact-shield",
      group: "more",
      line: `${who} accounts can become your friend only by scanning your code in person`,
    },
  ];
}

/** Hosting Spaces, with the size and length the host's tier gives them. */
function spacePerk(tier: Tier): TierPerk[] {
  const limits = SPACE_HOST_LIMITS[tier];
  if (!canHostSpace(tier) || canHostSpace("FREE") || !limits) return [];
  const length = limits.minutes === null ? "no time limit" : `${limits.minutes} minutes`;
  return [
    { id: "spaces", group: "more", line: `Host Spaces: up to ${limits.people} people, ${length}` },
  ];
}
