/**
 * A group's ban list — the use cases.
 *
 * A ban is the GROUP's fact, kept apart from anyone's personal block: it lands
 * in `group_bans`, never in Settings -> Blocked Users, and DMs and calls with the
 * person stay as they were. Local-first like every write: each use case writes
 * this device's intent and its outbox row in ONE transaction and returns. The
 * server judges the row by what this device knew (`base_seq`, stamped by the
 * outbox when the row is queued): a ban another admin lifted since is refused
 * `stale_write`, and this device converges to the server's list by reading the
 * group's topic.
 *
 * What the server does with a ban (serverless/group-ban) this device does ahead
 * of it, so the screen already shows it: a current member is removed
 * (the same local write as an admin's removal), a pending join request is
 * declined, and the person is listed as banned.
 *
 * The personal block is a SECOND write, queued in the same transaction behind
 * the ban when the admin asked for it (`alsoBlock`). It is not the ban's child
 * and not part of its commit: a block has its own home topic, version and
 * budget, and a ban the server refuses must not take the admin's decision to
 * block with it.
 *
 * The ban is never told to the banned person: what they see is the removal, or
 * the decline of a request, that they would see anyway.
 */

import { isPrivateGroup } from "./privateGroup";
import { groupFlowsOf } from "./groupFlowsRuntime";
import { banPrivateMember, unbanPrivateMember } from "./privateGroupFlows";
import type { CallBlockScope } from "@/calling/types/CallTypes";
import type { LocalDb } from "@/infrastructure/db";
import type { ConversationRepository } from "@/data/repositories/ConversationRepository";
import type { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { BlockPersonDeps } from "@/core/use-cases/blocks/blockPerson";
import type { GroupBanRepository } from "@/data/repositories/GroupBanRepository";
import { DomainError } from "@/core/use-cases/messages";
import { blockUserWithin } from "@/core/use-cases/blocks";
import { isGroupOwner } from "@/domain/group/owner";
import { generateUUID } from "@/shared/uuid";

export interface GroupBanDeps {
  db: LocalDb;
  conversationRepo: ConversationRepository;
  participantRepo: ConversationParticipantRepository;
  groupBanRepo: GroupBanRepository;
  outbox: OutboxRepository;
  now?: () => Date;
}

interface BanDeps extends GroupBanDeps {
  /** The admin's personal block, when asked for (the account's own record). */
  personBlock: Pick<BlockPersonDeps, "records" | "doors" | "selfUserId" | "senderKeys">;
  /** The 1:1 call with the person just blocked ends on this device. */
  endCallsOnBlock: (
    blockerUserId: string,
    blockedUserId: string,
    scope: CallBlockScope,
  ) => Promise<void>;
}

const nowDate = (now?: () => Date): Date => now?.() ?? new Date();

/**
 * Whether `actor` may ban `target` in the group `conversationId` — the server's
 * rule (oh.BanAuthority): an owner or admin, never the owner, an admin only by
 * the owner. Asked of the screen (to offer Ban at all) and of the use case (to
 * refuse before anything is written).
 */
export function canBanMember(
  group: { conversation_type: string; created_by: string | null } | null | undefined,
  actor: { userId: string; role: string | null },
  target: { userId: string; role: string | null },
): boolean {
  if (!group || group.conversation_type !== "GROUP") return false;
  if (actor.role !== "OWNER" && actor.role !== "ADMIN") return false;
  if (actor.userId === target.userId) return false;
  if (isGroupOwner(group, target.userId)) return false;
  if (target.role === "OWNER") return false;
  if (target.role === "ADMIN") return isGroupOwner(group, actor.userId);
  return true;
}

/**
 * Ban `targetUserId` from the group. `removedMember` is true when the person was
 * an accepted member: the caller then records the removal on the group's chain
 * (recordMembershipChange, waiting for `outboxId`), as for any removal by an
 * admin — the next send must bind to a head without them.
 */
export async function banFromGroup(
  input: { conversationId: string; adminUserId: string; targetUserId: string; alsoBlock: boolean },
  deps: BanDeps,
): Promise<{ outboxId: string; removedMember: boolean }> {
  const { conversationId, adminUserId, targetUserId } = input;
  if (adminUserId === targetUserId) throw new DomainError("CANNOT_BAN_SELF");
  if (await isPrivateGroup(deps.db, conversationId)) {
    // A private group's ban is the admins' own state and a `remove` link:
    // the chain records the removal itself, so the caller has no second step to take.
    await banPrivateMember(groupFlowsOf(), { conversationId, targetUserId });
    const wrote = input.alsoBlock
      ? await deps.db.runInTransaction(tx =>
          blockUserWithin(
            tx,
            { blockerUserId: adminUserId, blockedUserId: targetUserId },
            deps.personBlock,
          ),
        )
      : false;
    if (wrote) await deps.endCallsOnBlock(adminUserId, targetUserId, "USER");
    return { outboxId: "", removedMember: false };
  }
  const group = await deps.conversationRepo.findById(conversationId);
  if (!group) throw new DomainError("NOT_FOUND");
  if (group.conversation_type !== "GROUP") throw new DomainError("NOT_A_GROUP");
  const role = await deps.participantRepo.getAcceptedRole(conversationId, adminUserId);
  if (role !== "OWNER" && role !== "ADMIN") throw new DomainError("NOT_ALLOWED");
  if (isGroupOwner(group, targetUserId)) throw new DomainError("CANNOT_REMOVE_OWNER");

  const at = nowDate(deps.now);
  const ts = at.toISOString();
  const changeId = generateUUID();
  let outboxId = "";
  let removedMember = false;
  const wroteBlock = await deps.db.runInTransaction(async tx => {
    const target = await deps.participantRepo.find(conversationId, targetUserId, tx);
    const current = target && target.left_at === null ? target : null;
    const accepted = current?.acceptance_status === "ACCEPTED";
    if (
      !canBanMember(
        group,
        { userId: adminUserId, role },
        { userId: targetUserId, role: current && accepted ? current.role : null },
      )
    ) {
      throw new DomainError("NOT_ALLOWED");
    }
    if (current) {
      if (current.acceptance_status === "PENDING" && current.requested_by) {
        // A request is declined, as the server declines it in the same commit.
        await deps.participantRepo.updateAcceptanceLocal(
          current.participant_id,
          "DECLINED",
          ts,
          tx,
        );
      } else {
        // A member, or an invitation taken back: removed, as an admin's removal is.
        await deps.participantRepo.markLeftLocal(conversationId, targetUserId, ts, tx);
        removedMember = accepted;
      }
    }
    await deps.groupBanRepo.addIntent(
      {
        conversation_id: conversationId,
        user_id: targetUserId,
        banned_by: adminUserId,
        banned_at: at.getTime(),
      },
      tx,
    );
    const row = await deps.outbox.enqueue(tx, {
      op: "group.ban",
      idempotency_key: changeId,
      conversation_id: conversationId,
      payload: {
        change_id: changeId,
        conversation_id: conversationId,
        user_id: targetUserId,
        removed_at: ts,
      },
    });
    outboxId = row.outbox_id;
    return input.alsoBlock
      ? blockUserWithin(
          tx,
          { blockerUserId: adminUserId, blockedUserId: targetUserId },
          deps.personBlock,
        )
      : false;
  });
  if (wroteBlock) await deps.endCallsOnBlock(adminUserId, targetUserId, "USER");
  return { outboxId, removedMember };
}

/** Lift the ban of `targetUserId`. Nothing stands: nothing is sent. */
export async function unbanFromGroup(
  input: { conversationId: string; adminUserId: string; targetUserId: string },
  deps: GroupBanDeps,
): Promise<void> {
  const { conversationId, adminUserId, targetUserId } = input;
  if (await isPrivateGroup(deps.db, conversationId)) {
    await unbanPrivateMember(groupFlowsOf(), { conversationId, targetUserId });
    return;
  }
  const role = await deps.participantRepo.getAcceptedRole(conversationId, adminUserId);
  if (role !== "OWNER" && role !== "ADMIN") throw new DomainError("NOT_ALLOWED");
  await deps.db.runInTransaction(async tx => {
    if (!(await deps.groupBanRepo.find(conversationId, targetUserId, tx))) return;
    await deps.groupBanRepo.removeIntent(conversationId, targetUserId, tx);
    const changeId = generateUUID();
    await deps.outbox.enqueue(tx, {
      op: "group.unban",
      idempotency_key: changeId,
      conversation_id: conversationId,
      payload: {
        change_id: changeId,
        conversation_id: conversationId,
        user_id: targetUserId,
      },
    });
  });
}
