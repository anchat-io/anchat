/**
 * Read state in a direct conversation: `dm.receipt` → `receipt`.
 *
 * The receipt carries a POSITION — everything of the other party at or below
 * it is read — never a message id: positions are what both parties order by.
 * It goes to this account's other devices always (their unread counts follow
 * this one), and to the peer only while this account is not hidden there by
 * Ghost Trail (`receiptsReachPeers`), decided when the row is planned, so a
 * receipt queued before Ghost Trail was turned on is not sent to the peer after
 * it.
 *
 * Coalescing (a newer receipt replacing an unsent older one of the same
 * conversation, `receipt:<conversation_id>`) is the outbox's.
 */

import { encodeDmReceipt, mintDmEventId } from "@/data/crypto/v2/dmEvent";
import type { DmRowPlanner } from "@/infrastructure/delivery/interfaces";
import type { Tx } from "@/infrastructure/db";
import { selfHiddenIn } from "@/core/use-cases/settings/ghostTrail";
import { dmPayloadOf, DmRowUnreadableError, str } from "./sendDm";

export const DM_RECEIPT_OP = "dm.receipt";

export function dmReceiptPayload(p: {
  conversation_id: string;
  peer_user_id: string;
  read_through: number;
}): Record<string, unknown> {
  return { event_id: mintDmEventId(), ...p };
}

/**
 * Whether this account's read position goes to the other members of
 * `conversationId`: this account is not hidden there by Ghost Trail
 * (`selfHiddenIn`: the flag off, or an exception for the conversation's group).
 */
export async function receiptsReachPeers(
  tx: Pick<Tx, "get">,
  userId: string,
  conversationId: string,
): Promise<boolean> {
  return !(await selfHiddenIn(tx, userId, conversationId));
}

export function dmReceiptPlanner(): DmRowPlanner {
  return {
    async plan(row, tx) {
      const p = dmPayloadOf(row);
      const conversationId = str(row.op, p, "conversation_id");
      const readThrough = p.read_through;
      if (typeof readThrough !== "number") {
        throw new DmRowUnreadableError(row.op, "read_through is not a position");
      }
      if (!row.user_id) throw new DmRowUnreadableError(row.op, "the row names no account");
      const toPeer = await receiptsReachPeers(tx, row.user_id, conversationId);
      const eventId = str(row.op, p, "event_id");
      return {
        event: {
          type: "receipt",
          eventId,
          conversationId,
          body: encodeDmReceipt({ eventId, conversationId, readThrough }),
        },
        peers: toPeer ? [str(row.op, p, "peer_user_id")] : [],
        ownCopy: true,
      };
    },

    // Nothing to settle: the cursor moved on this device at the tap.
    async onPeerJobsSettled() {},
  };
}
