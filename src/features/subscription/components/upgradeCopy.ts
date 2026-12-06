/**
 * Copy mapping for UpgradeRequiredModal.
 *
 * Extracted to a pure-TS module so tests can verify wording without pulling
 * in React Native / expo-blur. Keep this file free of UI imports.
 */

import type { Tier } from "../types";
import {
  FREE_GROUP_MEMBER_LIMIT,
  PRIVATE_GROUP_MAX_MEMBERS,
  PUBLIC_GROUP_MAX_MEMBERS,
} from "../constants";

export type UpgradeReason =
  | "message-tier"
  | "member-cap"
  | "public-group"
  | "vip-only-group"
  | "join-tier"
  | "storage-quota"
  | "group-management"
  | "space-host"
  | "folders"
  | "wallet-chains";

interface UpgradeCopyEntry {
  title: string;
  body: string;
  cta: string;
}

export function copyFor(
  reason: UpgradeReason,
  currentTier: Tier,
  requiredTier?: Tier,
): UpgradeCopyEntry {
  const cta = "View plans";
  switch (reason) {
    case "message-tier":
      if (currentTier === "PREMIUM") {
        return {
          title: "Upgrade to message this user",
          body: "Premium accounts can't start conversations with VIP users. Upgrade to VIP to message anyone.",
          cta,
        };
      }
      return {
        title: "Upgrade to message this user",
        body: "Free accounts can only start conversations with other Free users. Upgrade to Premium to also reach Premium users, or to VIP to reach anyone.",
        cta,
      };
    case "member-cap":
      return {
        title: "Group is full",
        body: `Free groups are limited to ${FREE_GROUP_MEMBER_LIMIT} members (including you). Upgrade to Premium or VIP for groups of up to ${PRIVATE_GROUP_MAX_MEMBERS} members (${PUBLIC_GROUP_MAX_MEMBERS} in a public group).`,
        cta,
      };
    case "public-group":
      return {
        title: "Upgrade to create public groups",
        body: "Public groups (with a public slug, discoverable by anyone) are a Premium and VIP feature.",
        cta,
      };
    case "vip-only-group":
      return {
        title: "Upgrade to make a group VIP-only",
        body: "Only VIP members can make a group VIP-only. Upgrade to VIP to set it, or choose Open or Premium+.",
        cta,
      };
    case "join-tier": {
      // Hierarchical: a Premium+ group admits Premium AND VIP, so the target is
      // the cheapest tier that unlocks it (Premium), not a hardcoded VIP.
      const target = requiredTier === "VIP" ? "VIP" : "Premium";
      const audience = requiredTier === "VIP" ? "VIP members" : "Premium and VIP members";
      return {
        title: "Upgrade to join this group",
        body: `This group is for ${audience}. Upgrade to ${target} to request access.`,
        cta,
      };
    }
    case "storage-quota":
      return {
        title: "Storage limit reached",
        body:
          currentTier === "FREE"
            ? "Free accounts get 500 MB. Upgrade to Premium for 5 GB or VIP for 25 GB of storage."
            : "You've used all 5 GB of Premium storage. Upgrade to VIP for 25 GB.",
        cta,
      };
    case "group-management":
      return {
        title: "Upgrade to manage this group",
        body: "Group management (rename, members, avatar, rooms) requires Premium. Your group stays — chat as normal or delete it.",
        cta,
      };
    case "folders":
      return {
        title: "Folders are a paid feature",
        body:
          currentTier === "FREE"
            ? "Group your chats into folders and switch between them from the top of the list. Upgrade to start organising."
            : "Upgrade to group your chats into folders.",
        cta,
      };
    case "wallet-chains":
      return {
        title: "Unlock more wallets",
        body: "Your Solana wallet is free. Premium and VIP also unlock Ethereum, Base and Bitcoin. If your plan ends, these wallets lock again; the funds stay on their chains under your recovery phrase.",
        cta,
      };
    case "space-host":
      return {
        title: "Upgrade to host a Space",
        body: "Spaces are hosted by Premium and VIP members. A Premium Space holds 4 people for up to an hour; a VIP Space has no time limit. Anyone in the group can join one.",
        cta,
      };
  }
}
