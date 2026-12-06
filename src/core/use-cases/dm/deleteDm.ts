/**
 * Delete for everyone in a direct conversation: `dm.delete`.
 *
 * The tap is unchanged (`deleteMessage` / `deleteMessages`): the rows are
 * marked deleted locally, a message that never left this phone is taken back,
 * and ONE row is queued for the rest — now `dm.delete`, a `message.deleted`
 * deposit to the peer and to this account's other devices.
 *
 * The delete stands at a position on the author's clock: a version, as an
 * edit's is, so a copy of an older version arriving after it loses to it on
 * every device (`deleteFromSync` and the upsert both order by `server_seq`).
 */

import { encodeDmDeleted, mintDmEventId } from "@/data/crypto/v2/dmEvent";
import type { DmRowPlanner } from "@/infrastructure/delivery/interfaces";
import { logger } from "@/infrastructure/logger";
import {
  dmPayloadOf,
  DmRowUnreadableError,
  freshDmPayloadOf,
  positionOfRow,
  str,
  type DmPlannerDeps,
} from "./sendDm";

export const DM_DELETE_OP = "dm.delete";

export function dmDeletePayload(p: {
  conversation_id: string;
  peer_user_id: string;
  message_ids: string[];
  deleted_at: string;
}): Record<string, unknown> {
  return { event_id: mintDmEventId(), ...p };
}

function idsOf(op: string, p: Record<string, unknown>): string[] {
  const ids = p.message_ids;
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every(i => typeof i === "string")) {
    throw new DmRowUnreadableError(op, "no message_ids");
  }
  return ids as string[];
}

export function dmDeletePlanner(deps: DmPlannerDeps): DmRowPlanner {
  return {
    async plan(row, tx) {
      const p = dmPayloadOf(row);
      const conversationId = str(row.op, p, "conversation_id");
      const position = await positionOfRow(row, p, "position", conversationId, tx, deps);
      const eventId = str(row.op, p, "event_id");
      return {
        event: {
          type: "message.deleted",
          eventId,
          conversationId,
          body: encodeDmDeleted({
            eventId,
            conversationId,
            messageIds: idsOf(row.op, p),
            deletedAt: str(row.op, p, "deleted_at"),
            position,
          }),
        },
        peers: [str(row.op, p, "peer_user_id")],
        ownCopy: true,
        position,
      };
    },

    async onPeerJobsSettled(row, outcome, tx) {
      const p = await freshDmPayloadOf(row, tx);
      const ids = idsOf(row.op, p);
      if (outcome === "sent") {
        const position = p.position;
        if (typeof position !== "number") {
          throw new DmRowUnreadableError(row.op, "settled without the position its plan drew");
        }
        const deletedAt = str(row.op, p, "deleted_at");
        // What a confirmation of the delete settles: the rows SENT at the
        // delete's version, the retry records of the messages forgotten.
        for (const id of ids) await deps.messageRepo.deleteFromSync(id, deletedAt, position, tx);
      } else if (outcome === "refused") {
        // The peer was told nothing: the messages are back where they stood.
        await deps.messageRepo.restoreLocal(ids, tx);
      }
      // Parked: the delete stands on this device and is sent again at boot.
      logger.info("dm.delete.settled", { count: ids.length, outcome });
    },
  };
}
