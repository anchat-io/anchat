/**
 * Subscription / Tier constants
 */

import type { Tier } from "./types";

/** Tier badge color. `null` = no badge / no background tint (Free). */
export const TIER_COLORS: Record<Tier, string | null> = {
  FREE: null,
  PREMIUM: "#09ced2", // Cyan
  VIP: "#FBBF24", // Gold
};

/**
 * The NFT tier code the server stores (`nft_collection_type`, written by
 * nft-reconcile alone) → the tier. Which collections grant which tier is the
 * server's secret; the app only reads the code its own row carries.
 */
export const NFT_COLLECTION_TIER: Record<"100" | "700", "PREMIUM" | "VIP"> = {
  "100": "VIP",
  "700": "PREMIUM",
};

/** Tier-based feature limits. `null` = unlimited. */
export const STORAGE_QUOTA_BYTES: Record<Tier, number | null> = {
  FREE: 500 * 1024 * 1024, // 500 MB
  PREMIUM: 5 * 1024 * 1024 * 1024, // 5 GB
  VIP: 25 * 1024 * 1024 * 1024, // 25 GB
};

/**
 * The largest single file a tier may send, of any type (image, audio, video,
 * file) — the plaintext size. Checked at the tap
 * (`sealForUpload`) and ENFORCED by the server (`oramahost/rpc.go`
 * `MaxFileBytes`, at `attachment-upload-meta`); `tests/specs/tier-file-caps.test.ts`
 * holds the two equal.
 */
export const MAX_FILE_BYTES: Record<Tier, number> = {
  FREE: 50 * 1024 * 1024, // 50 MB
  PREMIUM: 100 * 1024 * 1024, // 100 MB
  VIP: 500 * 1024 * 1024, // 500 MB
};

export const PRIVATE_GROUP_LIMIT: Record<Tier, number | null> = {
  FREE: 1,
  PREMIUM: null,
  VIP: null,
};

/** A Free-plan group's size, creator included (participant-add's `oh.CanAddGroupMember`). */
export const FREE_GROUP_MEMBER_LIMIT = 5;

/**
 * How many a group holds whatever the plan, the server's
 * `oh.PublicGroupMaxMembers` / `oh.PrivateGroupMaxMembers`
 * (serverless/oramahost/grouplimits.go; `tests/specs/group-member-limits.test.ts`
 * holds them equal). A PUBLIC group: its accepted members (pending invitations
 * and join requests take no seat). A PRIVATE group: its set, members and
 * invitees together (`GROUP_MAX_MEMBERS`, the chain's rule, and the group log's
 * `GlogMaxSetTokens`). Only a paid account creates a public group.
 */
export const PUBLIC_GROUP_MAX_MEMBERS = 1024;
export const PRIVATE_GROUP_MAX_MEMBERS = 256;

/**
 * The live public groups an account may own, by plan, and the rooms one public
 * group holds: the server's (`oh.PublicGroupsOwnedLimit`, `oh.PublicGroupMaxRooms`
 * in serverless/oramahost/grouplimits.go), shown in the plan's perks.
 */
export const PUBLIC_GROUPS_OWNED_LIMIT: Record<Tier, number> = { FREE: 0, PREMIUM: 10, VIP: 50 };
export const PUBLIC_GROUP_MAX_ROOMS = 20;

/**
 * The cap a group's OWNER's plan puts on it, creator included. `null`: the plan
 * puts none, and the group's kind is the limit (`PUBLIC_GROUP_MAX_MEMBERS`,
 * `PRIVATE_GROUP_MAX_MEMBERS`) — never "unlimited".
 */
export const GROUP_MEMBER_LIMIT: Record<Tier, number | null> = {
  FREE: FREE_GROUP_MEMBER_LIMIT,
  PREMIUM: null,
  VIP: null,
};

// 20% off when paying in ANCHAT

/**
 * Hosting a Space (the server's `oh.SpaceLimits` / `oh.CanHostSpace`,
 * serverless/oramahost/spaces.go): who may host, how many may take part, and for
 * how long (`null` = no limit). FREE does not host; joining is open to everyone.
 * `tests/specs/tier-perks.test.ts` holds these equal to the Go source.
 */
export const SPACE_HOST_LIMITS: Record<Tier, { people: number; minutes: number | null } | null> = {
  FREE: null,
  PREMIUM: { people: 4, minutes: 60 },
  VIP: { people: 100, minutes: null },
};
