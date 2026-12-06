/**
 * A message pin in a direct conversation: `dm.pin` → `pin.set`.
 *
 * Either party may pin a message of a DM (today's DM rule). The event says
 * whether the message is pinned now and when on the sender's clock (`set_at`);
 * the receiver keeps the newer by that clock (`dmEventApplier`). The tap
 * writes the pin locally as today; once the peer's deposits land the local pin
 * takes `set_at` as its version.
 */

import { encodeDmPinSet, mintDmEventId } from "@/data/crypto/v2/dmEvent";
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

export const DM_PIN_OP = "dm.pin";

export function dmPinPayload(p: {
  conversation_id: string;
  peer_user_id: string;
  message_id: string;
  pinned: boolean;
  /** The local pin's row, for a pin; null for an unpin. */
  pin_id: string | null;
  pinned_by: string;
  pinned_at: string;
}): Record<string, unknown> {
  if (p.pinned !== (p.pin_id !== null)) {
    throw new Error("dmPinPayload: a pin names its row, an unpin none");
  }
  return { event_id: mintDmEventId(), ...p };
}

export function dmPinPlanner(deps: DmPlannerDeps): DmRowPlanner {
  return {
    async plan(row, tx) {
      const p = dmPayloadOf(row);
      const conversationId = str(row.op, p, "conversation_id");
      const setAt = await positionOfRow(row, p, "set_at", conversationId, tx, deps);
      const eventId = str(row.op, p, "event_id");
      if (typeof p.pinned !== "boolean") throw new Error("dm.pin: pinned is not a boolean");
      return {
        event: {
          type: "pin.set",
          eventId,
          conversationId,
          body: encodeDmPinSet({
            eventId,
            conversationId,
            messageId: str(row.op, p, "message_id"),
            pinned: p.pinned,
            setAt,
          }),
        },
        peers: [str(row.op, p, "peer_user_id")],
        ownCopy: true,
      };
    },

    async onPeerJobsSettled(row, outcome, tx) {
      const p = await freshDmPayloadOf(row, tx);
      const messageId = str(row.op, p, "message_id");
      if (outcome !== "sent") {
        logger.warn("dm.pin.not_delivered", { messageId, outcome });
        return;
      }
      if (p.pinned !== true) return;
      const setAt = p.set_at;
      if (typeof setAt !== "number")
        throw new DmRowUnreadableError(row.op, "settled without its set_at");
      await deps.pinRepo.upsertFromSync(
        {
          pin_id: str(row.op, p, "pin_id"),
          conversation_id: str(row.op, p, "conversation_id"),
          message_id: messageId,
          pinned_by: str(row.op, p, "pinned_by"),
          pinned_at: str(row.op, p, "pinned_at"),
          server_seq: setAt,
        },
        tx,
      );
    },
  };
}
