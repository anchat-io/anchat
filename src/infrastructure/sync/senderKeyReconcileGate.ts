/**
 * Whether this account may ask the server about a conversation's sender keys
 * and history yet: it is a SERVER-CONFIRMED member of it.
 *
 * The server answers a caller who is not a participant "not a participant", for
 * the sender-key reconcile and for `messages.history` alike, and a refusal that
 * was certain beforehand is not a failure to log. The first version of this gate read the local participant row's `acceptance_status`, and that
 * turns ACCEPTED at the TAP: a DM request's recipient taps accept, the row
 * says ACCEPTED, and the chat that opens asks for keys and history of a server
 * that does not have the op yet — it is still in the outbox (`senderKeyReconcile.failed … not a participant`, `messages.history_failed …
 * not a participant`). A public group's join requester asked as well, before the
 * approval, because nothing gated that path at all.
 *
 * So the gate reads the SERVER'S word, not the tap's: the row is ACCEPTED, not
 * left, and `accepted_seq` is set (migration 0171) — the seq of the event that
 * made it ACCEPTED, written only where the server's word is applied
 * (`message-request.accepted`, `participants.added`, the join approval, a
 * snapshot row) and cleared by every local write. `server_seq` could not say
 * it: the PENDING row an account is invited with is already stamped, and the tap
 * leaves the stamp alone.
 *
 * ONE gate for every path that asks the server about a conversation as a
 * member: the sender-key reconcile (the CompositionRoot drain) and the history
 * read (`useMessages`: scroll-back, the under-full probe, a jump to a message).
 * The two reads that start from the SERVER's own list of this account's
 * conversations do not ask here: `reconcileConversations` fetches history only
 * for the accepted conversations `conversation.sync-summary` names, and
 * `sync.backfill` is account-wide and answered from the server's membership, so
 * neither can be refused for it.
 *
 * Nothing is lost by waiting: the event that confirms the row is the one that
 * starts the work again — each acceptance handler records the reconcile's intent
 * (`enqueueKeyReconcile`) and emits `participants_changed` / `messages_changed`,
 * which re-arms the history probe. A row that is not there yet (a join requester
 * before its request is echoed, a group joined through a snapshot whose
 * membership row lands after its messages) is the same wait: the server would
 * answer "not a participant" for it too, and the row's arrival is the start.
 *
 * Each reason a conversation waits is its own value: no row, not accepted
 * (an invitation, a join request, a declined one), accepted here and not yet by
 * the server, and left. They are four different things to a person reading the
 * log and must not share a line.
 */
import type { Tx } from "@/infrastructure/db";
import { isConversationClosed } from "@/data/repositories/conversationWipes";
import { isNotAParticipantRefusal } from "@/infrastructure/sync/notAParticipant";

export type SenderKeyReconcileWait =
  "no_participant_row" | "not_accepted" | "acceptance_unconfirmed" | "left";

/** What the gate saw, for the one line that says why a conversation waits. */
export interface SenderKeyReconcileGateState {
  why: SenderKeyReconcileWait;
  /** null: no participant row. */
  acceptanceStatus: string | null;
  acceptedSeq: number | null;
  serverSeq: number | null;
}

export type SenderKeyReconcileGate =
  { start: true } | ({ start: false } & SenderKeyReconcileGateState);

export async function senderKeyReconcileGate(
  db: Pick<Tx, "get">,
  conversationId: string,
  selfUserId: string,
): Promise<SenderKeyReconcileGate> {
  const own = await db.get<{
    acceptance_status: string | null;
    left_at: string | null;
    accepted_seq: number | null;
    server_seq: number | null;
  }>(
    `SELECT acceptance_status, left_at, accepted_seq, server_seq FROM conversation_participants
      WHERE conversation_id = ? AND user_id = ?`,
    [conversationId, selfUserId],
  );
  if (own === null) {
    return {
      start: false,
      why: "no_participant_row",
      acceptanceStatus: null,
      acceptedSeq: null,
      serverSeq: null,
    };
  }
  // A NULL status is ACCEPTED, as on the server (COALESCE).
  const status = own.acceptance_status ?? "ACCEPTED";
  const seen = {
    acceptanceStatus: status,
    acceptedSeq: own.accepted_seq,
    serverSeq: own.server_seq,
  };
  // A member who LEFT: the erased-conversation guard (isConversationClosed) runs
  // before this and decides what the device keeps; this says only that the
  // server would not answer a caller it no longer counts a member.
  if (own.left_at !== null) return { start: false, why: "left", ...seen };
  if (status !== "ACCEPTED") return { start: false, why: "not_accepted", ...seen };
  if (own.accepted_seq === null) {
    return { start: false, why: "acceptance_unconfirmed", ...seen };
  }
  return { start: true };
}

/**
 * The fields of the line a waiting conversation is logged with: the state the
 * gate saw, flat, so a capture says which of the four it was.
 */
export function senderKeyReconcileWaitFields(
  conversationId: string,
  gate: { start: false } & SenderKeyReconcileGateState,
): Record<string, unknown> {
  return {
    conversationId,
    why: gate.why,
    acceptanceStatus: gate.acceptanceStatus,
    acceptedSeq: gate.acceptedSeq,
    serverSeq: gate.serverSeq,
  };
}

/**
 * What a sender-key reconcile that threw was, told apart (the gate above only
 * keeps out the refusals that were certain beforehand):
 *
 * - `closed_meanwhile`: the conversation was erased from this device while the
 *   reconcile was in flight (a wipe armed after the drain's closed check; seen
 *   as `conversation.wipes_drained {wiped:1}` right before the refusal). The
 *   server's "not a participant" is then the leave's own consequence.
 * - `not_a_participant`: the gate let the conversation through (the device holds
 *   a server-confirmed ACCEPTED, not-left row) and the server says, by name
 *   (`details.reason`), it is no participant. The device and the
 *   server disagree about the membership: a real divergence, named as such, and
 *   converged by the conversation's own reconcile.
 * - `failed`: anything else.
 */
export type SenderKeyReconcileFailure = "closed_meanwhile" | "not_a_participant" | "failed";

export async function senderKeyReconcileFailure(
  db: Pick<Tx, "get">,
  conversationId: string,
  err: unknown,
): Promise<SenderKeyReconcileFailure> {
  if (!isNotAParticipantRefusal(err)) return "failed";
  return (await isConversationClosed(db, conversationId))
    ? "closed_meanwhile"
    : "not_a_participant";
}
