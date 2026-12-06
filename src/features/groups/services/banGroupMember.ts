/**
 * An admin bans a person from a group: the use case, then the
 * removal on the group's chain when the person was a member.
 *
 * One function for every place that offers Ban — a join request (the group's
 * profile and the requests screen) and a member (the member sheet) — so none of
 * them forgets the second half: a member taken out is recorded on the chain as
 * any removal by an admin is (recordMembershipChange), waiting for the ban row
 * it belongs to, or the next send would still bind to a head that names them.
 * A request or an invitation has no seat on the chain.
 */

import { endCallsOnBlock } from "@/calling/endCallsOnBlock";
import { banFromGroup } from "@/core/use-cases/groups/groupBans";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { recordMembershipChange } from "./recordMembershipChange";

export async function banGroupMember(input: {
  conversationId: string;
  adminUserId: string;
  targetUserId: string;
  /** The personal block too: a second write, apart from the ban. */
  alsoBlock: boolean;
}): Promise<void> {
  const infra = getLocalFirstInfra();
  const { outboxId, removedMember } = await banFromGroup(input, {
    db: infra.db,
    conversationRepo: infra.conversationRepo,
    participantRepo: infra.participantRepo,
    groupBanRepo: infra.groupBanRepo,
    outbox: infra.outboxRepo,
    personBlock: infra.relations.block,
    endCallsOnBlock,
  });
  if (removedMember) {
    await recordMembershipChange(input.conversationId, { remove: [input.targetUserId] }, outboxId);
  }
}
