/**
 * A reaction in a direct conversation: `dm.react` → `reaction.set`.
 *
 * One reaction per (message, person) is a VALUE, not a log: the event says what
 * the sender's reaction now is (an emoji, or none) and when on its clock
 * (`set_at`), and the last writer by that clock wins on every device — the
 * repository's tombstone keeps a removal from being undone by a late copy of
 * the add it removed. A change of emoji is one event, not a remove and an add.
 *
 * The tap writes the reaction locally (PENDING) as today; the row is ordered
 * behind an older reaction act on the same message (`reaction:<message_id>`)
 * and behind the message's unsent `dm.send`. When the peer's deposits land,
 * the local row takes the act's `set_at` as its version — exactly what an echo
 * from a server used to give it.
 */

import { encodeDmReactionSet, mintDmEventId } from "@/data/crypto/v2/dmEvent";
import type { DmRowPlanner } from "@/infrastructure/delivery/interfaces";
import { logger } from "@/infrastructure/logger";
import {
  DmRowUnreadableError,
  dmPayloadOf,
  freshDmPayloadOf,
  positionOfRow,
  str,
  type DmPlannerDeps,
} from "./sendDm";

export const DM_REACT_OP = "dm.react";

export function dmReactPayload(p: {
  conversation_id: string;
  peer_user_id: string;
  message_id: string;
  user_id: string;
  /** The local reaction row's id; null for a removal. */
  reaction_id: string | null;
  emoji: string | null;
  created_at: string;
}): Record<string, unknown> {
  if ((p.reaction_id === null) !== (p.emoji === null)) {
    throw new Error("dmReactPayload: a reaction names its row and its emoji, a removal neither");
  }
  return { event_id: mintDmEventId(), ...p };
}

export function dmReactPlanner(deps: DmPlannerDeps): DmRowPlanner {
  return {
    async plan(row, tx) {
      const p = dmPayloadOf(row);
      const conversationId = str(row.op, p, "conversation_id");
      const setAt = await positionOfRow(row, p, "set_at", conversationId, tx, deps);
      const eventId = str(row.op, p, "event_id");
      return {
        event: {
          type: "reaction.set",
          eventId,
          conversationId,
          body: encodeDmReactionSet({
            eventId,
            conversationId,
            messageId: str(row.op, p, "message_id"),
            emoji: (p.emoji as string | null) ?? null,
            setAt,
          }),
        },
        peers: [str(row.op, p, "peer_user_id")],
        ownCopy: true,
      };
    },

    async onPeerJobsSettled(row, outcome, tx) {
      const p = await freshDmPayloadOf(row, tx);
      const conversationId = str(row.op, p, "conversation_id");
      const messageId = str(row.op, p, "message_id");
      if (outcome !== "sent") {
        // The reaction stays on this device as the user left it; the peer has
        // not seen it. Said by name, never folded into "sent".
        logger.warn("dm.react.not_delivered", { messageId, outcome });
        return;
      }
      const setAt = p.set_at;
      if (typeof setAt !== "number")
        throw new DmRowUnreadableError(row.op, "settled without its set_at");
      const userId = str(row.op, p, "user_id");
      if (p.emoji === null) {
        await deps.reactionRepo.deleteFromSync(messageId, userId, setAt, conversationId, tx);
      } else {
        await deps.reactionRepo.upsertFromSync(
          {
            reaction_id: str(row.op, p, "reaction_id"),
            message_id: messageId,
            user_id: userId,
            emoji: str(row.op, p, "emoji"),
            created_at: str(row.op, p, "created_at"),
            client_status: "SYNCED",
            server_seq: setAt,
          },
          conversationId,
          tx,
        );
      }
    },
  };
}
