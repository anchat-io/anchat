/**
 * Tier gates — pure functions that decide what each tier can do.
 *
 * No side effects, fully unit-testable. Called from UI guards and from the
 * action chokepoints (sendRequest, attachment upload, call initiation, etc).
 */

import {
  GROUP_MEMBER_LIMIT,
  MAX_FILE_BYTES,
  PRIVATE_GROUP_LIMIT,
  STORAGE_QUOTA_BYTES,
} from "./constants";
import contactRequestTiers from "./contactRequestTiers.json";
import type { Tier } from "./types";

/**
 * Cross-tier contact request rules.
 *
 *   Free  → can request: Free
 *   Premium → can request: Free, Premium
 *   VIP   → can request: Free, Premium, VIP (no restrictions)
 *
 * Lower tiers can only INITIATE conversations with same-or-lower tiers.
 * Higher tiers reach out first; lower tiers reply once contacted.
 *
 * The rows are `contactRequestTiers.json` (`scripts/contact-tiers-codegen.mjs`).
 * The server no longer sees who requests whom, so it holds no gate: the
 * RECIPIENT's device is the authority. It reads the requester's tier from
 * the verified tier certificate its reply door answers, and hides or silently declines
 * a request this rule refuses (`requestTierJudge.ts`). The sender's
 * search row (`searchRowTier`) and `requireContactTier` only refuse up front what the
 * recipient would refuse anyway. One rule, read on both sides from this one file.
 */
const CONTACT_REQUEST_TIERS: Readonly<Record<Tier, readonly Tier[]>> =
  contactRequestTiers as Record<Tier, Tier[]>;

export function canSendContactRequestTo(senderTier: Tier, recipientTier: Tier): boolean {
  return CONTACT_REQUEST_TIERS[senderTier].includes(recipientTier);
}

/**
 * Whether an account of `recipientTier` may be asked by every tier (the same rows): a request
 * to it needs no judgement of the requester's tier (the recipient's half).
 */
export function anyTierMayRequest(recipientTier: Tier): boolean {
  return (Object.keys(CONTACT_REQUEST_TIERS) as Tier[]).every(sender =>
    canSendContactRequestTo(sender, recipientTier),
  );
}

export function canCreatePrivateGroup(tier: Tier, currentPrivateGroupCount: number): boolean {
  const limit = PRIVATE_GROUP_LIMIT[tier];
  if (limit === null) return true;
  return currentPrivateGroupCount < limit;
}

export function canCreatePublicGroup(tier: Tier): boolean {
  return tier !== "FREE";
}

/**
 * Whether a member may be made a group ADMIN. Admin powers (moderation, member
 * management, group settings) are a paid capability, so an OWNER cannot delegate
 * ADMIN to a FREE member — that would create a FREE admin who is then blocked by
 * the per-action tier gates (the "made a FREE user admin, they can't do
 * anything" state). Mirror of the Go gate `oh.RequiresPaidTier` enforced in
 * serverless/participant-promote. Keep the two in sync.
 */
export function canBeGroupAdmin(targetTier: Tier): boolean {
  return targetTier === "PREMIUM" || targetTier === "VIP";
}

/**
 * Can the creator add another member to a group?
 * @param totalMemberCountAfterAdd — total members (incl. creator) AFTER the new one is added
 */
export function canAddGroupMember(creatorTier: Tier, totalMemberCountAfterAdd: number): boolean {
  const limit = GROUP_MEMBER_LIMIT[creatorTier];
  if (limit === null) return true;
  return totalMemberCountAfterAdd <= limit;
}

/**
 * Public-group join allowlist. `allowed` is the `conversations.join_allowed_tiers`
 * value — a CSV set of tiers, or "" for OPEN (anyone). A user may join iff their
 * tier is in the set (membership). Group joins are HIERARCHICAL: the presets
 * store hierarchical sets ("PREMIUM,VIP" for Premium+, "VIP" for VIP-only — see
 * joinPresetToTiers), so a VIP is admitted to any Premium+ group (higher tier
 * inherits lower-tier access). Mirror of Go oh.CanJoinByTiers. Keep in sync.
 */
export function canJoinByTiers(allowed: string | null | undefined, myTier: Tier): boolean {
  const a = (allowed ?? "").trim();
  if (a === "") return true;
  return a
    .split(",")
    .map(s => s.trim())
    .includes(myTier);
}

/**
 * What a locked join door asks for — the SINGLE derivation shared by the Public
 * Groups list and the group preview. The two are the same door into
 * the same group; before this, the list computed "locked, cheapest tier, this
 * label" inline and the preview had no copy of it at all, so a link opened
 * straight to an ungated "Request to Join".
 *
 * Returns null when `myTier` may join (open group, or already admitted). Otherwise
 * the tier they must reach and the chip label to show. `requiredTier` is the
 * CHEAPEST tier in the allowlist — joins are hierarchical, so a Premium+ group
 * (PREMIUM,VIP) admits VIP too and the upgrade target is Premium, not VIP. Label
 * mirrors the create-group presets: "Premium+" (Premium or above) / "VIP only".
 */
interface JoinRequirement {
  requiredTier: Tier;
  label: string;
}
export function joinRequirement(
  allowed: string | null | undefined,
  myTier: Tier,
): JoinRequirement | null {
  if (canJoinByTiers(allowed, myTier)) return null;
  const set = (allowed ?? "").trim();
  const requiredTier: Tier = set.includes("PREMIUM") ? "PREMIUM" : "VIP";
  return { requiredTier, label: requiredTier === "VIP" ? "VIP only" : "Premium+" };
}

/** Where the viewer stands with a group, as a join control needs to know it. */
type JoinMembership = "ACTIVE" | "PENDING" | "DECLINED" | "NONE";

/**
 * The locked state a join control shows, or null for its normal action — the
 * whole rule, shared by the Public Groups list and the group preview.
 *
 * Only a NON-member (NONE, or DECLINED and free to ask again) can be locked: a
 * member never sees a join control, and a pending request is withdrawn with the
 * same button, which must stay usable. Nothing is locked while the viewer's tier
 * or the group's policy is still UNKNOWN — the client does not guess either way
 * (a VIP must never see a lock flash while their tier loads), and the server gate
 * in join-request-create decides.
 */
export function joinLockFor(
  membership: JoinMembership,
  myTier: Tier | null,
  allowed: string | null | undefined,
): JoinRequirement | null {
  if (membership !== "NONE" && membership !== "DECLINED") return null;
  if (myTier === null || typeof allowed !== "string") return null;
  return joinRequirement(allowed, myTier);
}

/**
 * The 3 UI access levels → join_allowed_tiers value. Tiers are HIERARCHICAL for
 * group joins (a higher tier inherits a lower tier's access), so "Premium+"
 * admits BOTH Premium and VIP (paid members) and "VIP-only" is the exclusive top
 * level. Implemented via the CSV whitelist:
 *   OPEN → "" · PREMIUM_PLUS → "PREMIUM,VIP" · VIP_ONLY → "VIP".
 */
export type JoinPreset = "OPEN" | "PREMIUM_PLUS" | "VIP_ONLY";
/** Human-readable help line for each join preset — spells out who is admitted.
 *  Single source shared by the create-group and edit-group tier selectors. */
export const JOIN_PRESET_HELP: Record<JoinPreset, string> = {
  OPEN: "Anyone can request to join, regardless of tier.",
  PREMIUM_PLUS: "Premium and VIP members can join — only Free is excluded.",
  VIP_ONLY: "Only VIP members can join — Free and Premium are excluded.",
};
export function joinPresetToTiers(preset: JoinPreset): string {
  if (preset === "PREMIUM_PLUS") return "PREMIUM,VIP";
  if (preset === "VIP_ONLY") return "VIP";
  return "";
}
/**
 * Whether `tier` may set a public group's join list to `preset`: never one
 * that leaves out the setter's own tier, so VIP-only is a VIP's to set. A
 * Premium member could make a group VIP-only — one they could not themselves
 * have asked to join. The join rule itself, so the
 * two can never disagree; the server applies the same (oh.CanSetJoinAllowedTiers).
 */
export function canSetJoinPreset(tier: Tier, preset: JoinPreset): boolean {
  return canJoinByTiers(joinPresetToTiers(preset), tier);
}

export function joinTiersToPreset(allowed: string | null | undefined): JoinPreset {
  const a = (allowed ?? "").trim();
  if (a === "VIP") return "VIP_ONLY";
  // "PREMIUM,VIP" is the canonical Premium+ value; a bare "PREMIUM" is a legacy
  // exact-whitelist group — surface both as Premium+ so a re-save migrates it
  // forward (Premium+ now includes VIP).
  if (a === "PREMIUM,VIP" || a === "PREMIUM") return "PREMIUM_PLUS";
  return "OPEN";
}

export function canEditUsername(tier: Tier): boolean {
  return tier !== "FREE";
}

export function canUseGhostTrail(tier: Tier): boolean {
  return tier !== "FREE";
}

/**
 * Adding people to a call, which makes it a group call: a paid tier only. The server
 * refuses a Free caller with its tier gate (group-call-create, group-call-add).
 */
export function canAddToCall(tier: Tier): boolean {
  return tier !== "FREE";
}

/** Hosting a Space: a paid tier only (space-start, `oh.CanHostSpace`). */
export function canHostSpace(tier: Tier): boolean {
  return tier !== "FREE";
}

/** Invite Only: the server refuses turning it on for FREE (user-settings-update, premiumToggleFields). */
export function canUseInviteOnly(tier: Tier): boolean {
  return tier !== "FREE";
}

/** The chains the wallet shows. Names are the ones the send flow and the RPC proxies use. */
export type WalletChain = "solana" | "ethereum" | "base" | "bitcoin";

/**
 * Which wallet chains a tier unlocks: Solana
 * is every account's; Ethereum, Base and Bitcoin are Premium and VIP. ONE rule:
 * the wallet screen, the background warm and the perk list all ask it. Mirror of
 * the Go `oh.WalletChainUnlocked` (rpc-evm answers TIER_GATE with it). Keep the
 * two in sync.
 */
export function canUseWalletChain(tier: Tier, chain: WalletChain): boolean {
  if (chain === "solana") return true;
  return tier === "PREMIUM" || tier === "VIP";
}

export function canUseScreenshotBlock(tier: Tier): boolean {
  return tier === "PREMIUM" || tier === "VIP";
}

export function canUseTouchReveal(tier: Tier): boolean {
  return tier === "PREMIUM" || tier === "VIP";
}

/**
 * Manual folders on the chat list.
 *
 * Gates CREATING and FILING only. A lapsed subscription hides the strip and
 * drops every conversation back into one list — the appearance FREE has always
 * had — but the folders and their assignments stay, so renewing restores them
 * intact. Deleting someone's organisation because a payment failed is not a
 * thing this does.
 */
export function canUseFolders(tier: Tier): boolean {
  return tier !== "FREE";
}

export function canUseVoiceMask(tier: Tier): boolean {
  return tier === "PREMIUM" || tier === "VIP";
}

/**
 * Wallet Cloak. Cloak is a paid feature and user-wallets returns no FREE
 * user's address (a Free user's Solana address is the identity address,
 * and Free cannot cloak it), so for FREE there is nothing to cloak.
 */
export function canUseWalletCloak(tier: Tier): boolean {
  return tier === "PREMIUM" || tier === "VIP";
}

/** Network/IPFS storage cap in bytes. `null` = unlimited. */
export function getStorageQuotaBytes(tier: Tier): number | null {
  return STORAGE_QUOTA_BYTES[tier];
}

/** Pre-upload quota check. Returns false when the upload would push the user past their cap. */
/** The largest file (plaintext bytes) the tier may send, of any type. */
export function maxFileBytes(tier: Tier): number {
  return MAX_FILE_BYTES[tier];
}

export function canUploadAttachment(
  tier: Tier,
  currentUsageBytes: number,
  fileSizeBytes: number,
): boolean {
  const limit = STORAGE_QUOTA_BYTES[tier];
  if (limit === null) return true;
  return currentUsageBytes + fileSizeBytes <= limit;
}

/**
 * Inputs needed to decide whether the actor may modify a group. Pure data —
 * resolved by the caller from the conversation row + count queries before
 * passing in.
 */
interface GroupManagementContext {
  group: { is_public?: number };
  groupMemberCount: number;
  /**
   * How many private groups the actor owns in total. >1 means the actor
   * exceeds the FREE private-group cap, which forces every private group they
   * own into "over-limit" state.
   */
  ownedPrivateGroupCount: number;
}

/**
 * A group is "over the FREE tier limits" when any of: it's public, has more
 * than 5 members, or the actor already owns more than 1 private group.
 *
 * The flag is the gate behind the soft-lock — FREE actors can manage groups
 * that fit the FREE tier (a single small private group), but anything beyond
 * that is read-only until they upgrade.
 */
function isGroupOverFreeLimits(ctx: GroupManagementContext): boolean {
  if (ctx.group.is_public === 1) return true;
  const memberLimit = GROUP_MEMBER_LIMIT.FREE;
  if (memberLimit !== null && ctx.groupMemberCount > memberLimit) return true;
  const privateLimit = PRIVATE_GROUP_LIMIT.FREE;
  if (privateLimit !== null && ctx.ownedPrivateGroupCount > privateLimit) return true;
  return false;
}

/**
 * Whether the actor may perform modify-actions on a group (rename, avatar,
 * description, members, rooms, settings). PREMIUM/VIP can always manage; FREE
 * is restricted to groups that don't exceed FREE limits.
 *
 * Allowed actions even when this returns false: send message, view, leave,
 * and (for owners) delete-the-whole-group.
 */
export function canManageGroup(actorTier: Tier, ctx: GroupManagementContext): boolean {
  if (actorTier !== "FREE") return true;
  return !isGroupOverFreeLimits(ctx);
}

// ─── Private groups: the same limits, judged on certificates ───
//
// A private group has no server row, so no server answers TIER_GATE for it: the
// chain refuses (`groupRules.ts`, T-CAP / T-ADMIN / T-OWNER / T-FEATURE) and every
// member's device is the judge. These gates are the AUTHOR's early line, the same
// rules asked before anything is signed, so the UI refuses exactly what the chain
// would and nothing is queued, signed or announced that every reader would drop
// (`tests/specs/group-tier-certs.test.ts` holds the two equal, case by case).
//
// The input is a PROVEN tier: what a certificate valid at the link's time says
// (`TierCertService.certsFor`), or `null` when this device holds none. `null` is
// NOT Free: a missing fact and a Free fact are different (architecture: two facts
// never share one representation), so a refusal says which (`reason`), and a
// screen shows "unproven" as loading or "your plan is being confirmed", never as
// the Free lock. The chain refuses both, because a rule that needs a certificate
// is not met by none.

/** The tier a valid certificate proves, or `null` (no certificate valid at that time: unknown). */
export type ProvenTier = Tier | null;

/** Allowed, or refused as a plan fact (`free`) or for want of a proof (`unproven`). */
export type CertGate = { ok: true } | { ok: false; reason: "free" | "unproven" };

const ALLOWED: CertGate = { ok: true };

function paidGate(proven: ProvenTier): CertGate {
  if (proven === null) return { ok: false, reason: "unproven" };
  return proven === "PREMIUM" || proven === "VIP" ? ALLOWED : { ok: false, reason: "free" };
}

/**
 * T-CAP. Whether a private group may have `seatsAfter` seats (an invitation counts
 * every seat, invitees included; an acceptance counts the accepted members): up to
 * the Free limit needs no certificate, beyond it needs the OWNER's paid one.
 */
export function privateGroupSeatsGate(ownerProven: ProvenTier, seatsAfter: number): CertGate {
  const limit = GROUP_MEMBER_LIMIT.FREE;
  if (limit === null || seatsAfter <= limit) return ALLOWED;
  return paidGate(ownerProven);
}

/** T-ADMIN and T-OWNER. Making a member an admin, or the owner, needs the TARGET's paid certificate. */
export function privateGroupRoleGate(targetProven: ProvenTier): CertGate {
  return paidGate(targetProven);
}

/**
 * T-FEATURE. Turning screenshot protection on, or setting a non-default background,
 * needs the AUTHOR's paid certificate. Clearing either stays open (a downgraded
 * admin is never stuck with a setting they cannot remove), as on main.
 */
export function privateGroupFeatureGate(
  authorProven: ProvenTier,
  change: { screenshotTurnedOn: boolean; backgroundSet: boolean },
): CertGate {
  if (!change.screenshotTurnedOn && !change.backgroundSet) return ALLOWED;
  return paidGate(authorProven);
}

/**
 * `canManageGroup` for a private group, on the actor's proven tier. A paid actor
 * manages; a FREE one only a group inside the Free limits (members, and the one
 * private group the client alone can stop them at: creating a group is local).
 * Unproven is its own answer (only asked when the group is over the limits), so the
 * soft-lock never flashes for a paid owner whose certificate is still on its way.
 */
export function canManagePrivateGroup(
  actorProven: ProvenTier,
  ctx: { groupMemberCount: number; ownedPrivateGroupCount: number },
): CertGate {
  // A group inside the Free limits is anyone's to manage: no plan fact is needed.
  if (!isGroupOverFreeLimits({ group: { is_public: 0 }, ...ctx })) return ALLOWED;
  return paidGate(actorProven);
}
