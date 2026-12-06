/**
 * The ONE contact record a co-member of a private group has ("one door per
 * pair, whatever relates them"), shared by the group log's pair-door adapter (`pairDoors.ts`):
 * the peer's record gains the group in `via_groups`, and a closed or absent record becomes a
 * new `co_member` generation. A pair that is already a contact keeps its state.
 *
 * Also the outbox op every group control travels as (`grp.control`, planned by the group
 * flows' planner as a DM-class deposit).
 */

import { coMemberConversationId, newContact, type ContactBody } from "./doorKeeper";

/** The outbox op group controls travel as; its planner is the flows'. */
export const GRP_CONTROL_OP = "grp.control" as const;

export function contactWithGroup(
  held: ContactBody | null,
  peerUserId: string,
  conversationId: string,
  at: number,
): ContactBody {
  const groups = [...new Set([...(held?.via_groups ?? []), conversationId])].sort();
  if (!held || held.state === "closed") {
    return {
      ...newContact({
        conversationId: coMemberConversationId(peerUserId),
        generation: (held?.generation ?? 0) + 1,
        state: "co_member",
        at,
        previous: held,
      }),
      via_groups: groups,
    };
  }
  return { ...held, via_groups: groups };
}
