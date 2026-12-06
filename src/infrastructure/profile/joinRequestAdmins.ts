/**
 * What an acknowledged `join-request.create` settles for the profile.
 *
 * A requester sees nothing of the group it asks to join — but the people it asks must see WHO is
 * asking. The server's answer names the group's current owner and admins (`admin_user_ids`); this
 * device keeps them (`profile_join_admins`) in the transaction that marks the row SYNCED, and says
 * so after the commit twice: `JOIN_REQUEST_ANSWERED` first, which grants the people named from
 * this device before anything else (`ProfileDistribution.onJoinRequestAnswered`), then
 * `conversations_changed`, which makes the whole distribution look again. A card (a public group)
 * or the full profile (a private one) goes to their devices, once, and only while the request is
 * pending (`profileAudience`).
 *
 * An answer without the list throws: the row then stays in flight, loudly, instead of being marked
 * done with the requester never shown. "No admins" is `[]`, a different fact from "no answer".
 */
import type { ProfileKeyRepository } from "@/data/repositories/ProfileKeyRepository";
import type { Tx } from "@/infrastructure/db";
import type { OutboxRow } from "@/infrastructure/sync/types";

/**
 * A join request of this device was answered and its admins kept (`{ conversationId }`). A
 * command: its handler needs the payload, so it is never folded into a payload-less flush.
 */
export const JOIN_REQUEST_ANSWERED = "join_request_answered";

export async function settleJoinRequestAdmins(
  keys: Pick<ProfileKeyRepository, "replaceJoinAdmins">,
  input: { row: Pick<OutboxRow, "outbox_id" | "conversation_id">; ack: unknown },
  tx: Tx,
): Promise<void> {
  const admins = (input.ack as { admin_user_ids?: unknown } | null)?.admin_user_ids;
  const conversationId = input.row.conversation_id;
  if (
    !conversationId ||
    !Array.isArray(admins) ||
    !admins.every(a => typeof a === "string" && a !== "")
  ) {
    throw new Error(
      `join-request.create ack for outbox row ${input.row.outbox_id} carries no admin_user_ids`,
    );
  }
  await keys.replaceJoinAdmins(conversationId, admins as string[], tx);
  // In this order: the scoped grant is queued ahead of the full pass, which would otherwise
  // reach the admins after every other holder.
  // MUTATION: emitted after `conversations_changed` — the admins wait behind the whole pass.
  tx.emit(JOIN_REQUEST_ANSWERED, { conversationId });
  tx.emit("conversations_changed", { conversationId });
}
