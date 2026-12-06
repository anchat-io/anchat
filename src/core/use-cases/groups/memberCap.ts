/**
 * The member cap, asked before an admission is queued.
 *
 * The server decides (serverless/participant-add): the cap follows the GROUP
 * CREATOR's tier, and counts the accepted members plus the genuinely new seats of
 * the batch — an id with no current row; a current PENDING or ACCEPTED member
 * takes no new seat. This is the same rule on what the device holds, so an
 * admission the server would refuse for size is refused here, and nothing is
 * written, queued or announced as added.
 *
 * `ownerTier` is what this device knows of the owner's plan (`null`: it does not,
 * and the server's refusal — told by useOutboxFailureHandler — is the only
 * check). Never read as FREE: unknown is not Free.
 */
import type { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import {
  canAddGroupMember,
  privateGroupFeatureGate,
  privateGroupRoleGate,
  privateGroupSeatsGate,
  type CertGate,
  type ProvenTier,
} from "@/features/subscription/gates";
import type { Tier } from "@/features/subscription/types";
import { PUBLIC_GROUP_MAX_MEMBERS } from "@/features/subscription/constants";
import { DomainError } from "@/core/use-cases/messages";

export const TIER_GATE_MEMBER_CAP = "TIER_GATE_MEMBER_CAP";

/**
 * The group's own ceiling, which no plan lifts: a public
 * group's `PUBLIC_GROUP_MAX_MEMBERS` (the server's `group_max_members`), a private
 * group's `PRIVATE_GROUP_MAX_MEMBERS` (the chain's `GROUP_FULL`). A fact apart from
 * the plan's cap, so a code apart: the screen offers no upgrade for it.
 */
export const GROUP_MAX_MEMBERS_REACHED = "GROUP_MAX_MEMBERS_REACHED";

/** A group at its ceiling, and what the ceiling is. */
export class GroupMaxMembersError extends DomainError {
  constructor(readonly limit: number) {
    super(GROUP_MAX_MEMBERS_REACHED, `This group holds at most ${limit} members; nobody was added`);
    this.name = "GroupMaxMembersError";
  }
}

/**
 * A server (public) group's room for `userIds`: the owner's plan (`ownerTier`,
 * `null` when this device does not know it: that check is the server's alone),
 * then a public group's ceiling (`PUBLIC_GROUP_MAX_MEMBERS`), which needs no tier.
 * Counted as the server counts: the accepted members, and the new seats (an id
 * with no current row; a pending invitee takes none).
 */
export async function assertGroupHasRoomFor(
  input: {
    conversationId: string;
    userIds: readonly string[];
    ownerTier: Tier | null;
  },
  deps: { participantRepo: ConversationParticipantRepository },
): Promise<void> {
  const seated = (await deps.participantRepo.listActive(input.conversationId)).length;
  let newSeats = 0;
  for (const userId of new Set(input.userIds)) {
    const existing = await deps.participantRepo.find(input.conversationId, userId);
    if (!existing || existing.left_at) newSeats += 1;
  }
  if (newSeats === 0) return;
  if (input.ownerTier !== null && !canAddGroupMember(input.ownerTier, seated + newSeats)) {
    throw new DomainError(
      TIER_GATE_MEMBER_CAP,
      "This group is full on its owner's plan; nobody was added",
    );
  }
  if (seated + newSeats > PUBLIC_GROUP_MAX_MEMBERS) {
    throw new GroupMaxMembersError(PUBLIC_GROUP_MAX_MEMBERS);
  }
}

// ─── Private groups: the chain's tier rules, asked before anything is signed ─────
//
// A private group has no server to say TIER_GATE: `groupRules.ts`
// refuses a link that breaks T-CAP / T-ADMIN / T-OWNER / T-FEATURE, on every
// member's device. These are the AUTHOR's early line, over the SAME state the chain
// judges (the head's members, from `groupHead`) and the SAME proven tiers a
// certificate gives (`TierCertService.certsFor`), so a refusal here is exactly a
// refusal the readers would make, with the words the server used on main. An
// UNPROVEN owner (no valid certificate) refuses beyond five seats like a Free one,
// because the chain does; the error says which (`reason`) so a screen can say "your
// plan is being confirmed" and never "Free".

/** Why a private-group tier gate refused: a plan fact, or no proof of one. */
export class PrivateGroupTierGateError extends DomainError {
  constructor(
    code: string,
    message: string,
    readonly reason: "free" | "unproven",
  ) {
    super(code, message);
    this.name = "PrivateGroupTierGateError";
  }
}

function refuseUnless(gate: CertGate, code: string, message: string): void {
  if (!gate.ok) throw new PrivateGroupTierGateError(code, message, gate.reason);
}

/**
 * An invitation of `inviteeIds`: the chain counts every seat of the link after it,
 * invitees included, and an id already a member takes none. Main's words (the
 * member-cap copy the server's TIER_GATE answered with).
 */
export function assertPrivateGroupHasRoomFor(input: {
  members: ReadonlyArray<{ userId: string }>;
  inviteeIds: readonly string[];
  ownerProven: ProvenTier;
}): void {
  const held = new Set(input.members.map(m => m.userId));
  let seats = held.size;
  for (const id of new Set(input.inviteeIds)) if (!held.has(id)) seats += 1;
  if (seats === held.size) return;
  refuseUnless(
    privateGroupSeatsGate(input.ownerProven, seats),
    TIER_GATE_MEMBER_CAP,
    "This group is full on its owner's plan; nobody was added",
  );
}

/**
 * An acceptance: the chain counts the ACCEPTED members after it, the acceptor
 * included, and a sixth needs the owner's paid certificate.
 */
export function assertPrivateAcceptWithinCap(input: {
  members: ReadonlyArray<{ status: "INVITED" | "ACCEPTED" }>;
  ownerProven: ProvenTier;
}): void {
  const acceptedAfter = input.members.filter(m => m.status === "ACCEPTED").length + 1;
  refuseUnless(
    privateGroupSeatsGate(input.ownerProven, acceptedAfter),
    TIER_GATE_MEMBER_CAP,
    "This group is full on its owner's plan; nobody was added",
  );
}

export const TIER_GATE_ADMIN_REQUIRES_PAID = "TIER_GATE_ADMIN_REQUIRES_PAID";
export const TIER_GATE_OWNER_REQUIRES_PAID = "TIER_GATE_OWNER_REQUIRES_PAID";
export const TIER_GATE_GROUP_FEATURE = "TIER_GATE_GROUP_FEATURE";

/** T-ADMIN: a promotion to admin needs the target's paid certificate. */
export function assertPrivateAdminAllowed(targetProven: ProvenTier): void {
  refuseUnless(
    privateGroupRoleGate(targetProven),
    TIER_GATE_ADMIN_REQUIRES_PAID,
    "Only Premium or VIP members can be made an admin",
  );
}

/** T-OWNER: a hand-over of the group needs the successor's paid certificate. */
export function assertPrivateOwnerAllowed(targetProven: ProvenTier): void {
  refuseUnless(
    privateGroupRoleGate(targetProven),
    TIER_GATE_OWNER_REQUIRES_PAID,
    "Only Premium or VIP members can become the owner",
  );
}

/** T-FEATURE: screenshot protection and a non-default background need the author's paid certificate. */
export function assertPrivateFeatureAllowed(
  authorProven: ProvenTier,
  change: { screenshotTurnedOn: boolean; backgroundSet: boolean },
): void {
  refuseUnless(
    privateGroupFeatureGate(authorProven, change),
    TIER_GATE_GROUP_FEATURE,
    change.screenshotTurnedOn
      ? "Screenshot protection requires Premium or VIP"
      : "Chat backgrounds require Premium or VIP",
  );
}
