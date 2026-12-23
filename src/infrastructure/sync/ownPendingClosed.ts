/**
 * This account's own pending rows that ended while the device was away.
 *
 * The snapshot states only rows that still stand, and a page is applied as upserts of the rows it
 * lists: an own join request rejected, withdrawn on another device or ended with its group, or an
 * invitation revoked or declined elsewhere, is never listed again, and the row this device held
 * stayed pending for good — the request could neither be seen to end nor be asked again. Page 0
 * now states every conversation where the account's own row still stands
 * (`own_open_conversations`); an own pending row this device held BEFORE it asked, in a
 * conversation the list leaves out, has ended, and is closed the way a withdrawal leaves it
 * (`left_at` set, no seq). The device learns only that it ended, never how or when.
 *
 * Four guards, every one load-bearing:
 *  - only a conversation the SERVER holds (`seq_domain = 'server'`): a private group's invitation
 *    and a DM request live on devices alone and are absent from every server list by construction;
 *  - only a row read before the call and still exactly as read (open, PENDING, the same
 *    `server_seq`): a row that moved meanwhile heard something newer than the list;
 *  - no own `join-request.create` for it unsettled, or settled at or after the call: that request
 *    may have reached the server after the list was read;
 *  - only when the page carries the list: an older server, or a page without it, closes nothing.
 *
 * Without a seq the close leaves `server_seq` as it was, so anything newer from the server still
 * lands (a re-invite, a new request, an approval on a later page).
 */
import type { Tx } from "@/infrastructure/db";
import type { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { ROW_UNSETTLED } from "@/data/repositories/OutboxRepository";
import { JOIN_REQUEST_CREATE_OP } from "@/core/use-cases/groups/rollbackRejectedJoinRequest";

/** An own row this device held open and pending before it asked for page 0. */
export interface OwnPendingRow {
  conversationId: string;
  serverSeq: number | null;
}

/**
 * The own rows this device holds open and pending — requests and invitations alike — in a
 * conversation the server holds, each with its version. Read on the write connection, before the
 * call: what it returns is what the list is judged against.
 */
export async function readOwnPendingRows(
  db: { getAllFresh: <T>(sql: string, args?: readonly (string | number | null)[]) => Promise<T[]> },
  selfUserId: string,
): Promise<OwnPendingRow[]> {
  const rows = await db.getAllFresh<{ conversation_id: string; server_seq: number | null }>(
    `SELECT p.conversation_id, p.server_seq
       FROM conversation_participants p
       JOIN conversations c ON c.conversation_id = p.conversation_id
      WHERE p.user_id = ? AND p.left_at IS NULL
        AND p.acceptance_status = 'PENDING'
        -- A group's alone, as the list the server states: a room carries no own pending row.
        AND c.conversation_type = 'GROUP'
        -- MUTATION: dropped — a private group's invitation or a DM request, never on any
        -- server list, closed at the first snapshot.
        AND c.seq_domain = 'server'`,
    [selfUserId],
  );
  return rows.map(r => ({ conversationId: r.conversation_id, serverSeq: r.server_seq }));
}

/**
 * Close, in the caller's transaction, each row of `before` that `listed` leaves out and that
 * still stands exactly as read. Returns how many it closed, how many it kept for an own request
 * the server may have taken after the list was read, and whether any own request of this account
 * may have been answered around the list's read (`requestsMayBeAnswered`).
 */
export async function closeOwnPendingTheListLeftOut(
  tx: Tx,
  deps: { participantRepo: Pick<ConversationParticipantRepository, "markLeftLocal"> },
  input: {
    selfUserId: string;
    before: readonly OwnPendingRow[];
    listed: readonly string[];
    /** When page 0 was asked for: an own request settled at or after it may postdate the list. */
    requestedAt: string;
    leftAt: string;
  },
): Promise<{ closed: number; keptForOwnRequest: number; requestsMayBeAnswered: boolean }> {
  const listed = new Set(input.listed);
  let closed = 0;
  let keptForOwnRequest = 0;
  for (const row of input.before) {
    if (listed.has(row.conversationId)) continue;
    const now = await tx.get<{ server_seq: number | null }>(
      `SELECT server_seq FROM conversation_participants
        WHERE conversation_id = ? AND user_id = ?
          AND left_at IS NULL AND acceptance_status = 'PENDING'`,
      [row.conversationId, input.selfUserId],
    );
    // MUTATION: the version not compared — a row the server restated at the same seq the list
    // could not know of is closed, and nothing at that seq ever reopens it.
    if (!now || now.server_seq !== row.serverSeq) continue;
    const ownRequest = await tx.get<{ one: number }>(
      `SELECT 1 AS one FROM outbox o
        WHERE o.op = ? AND o.conversation_id = ? AND o.user_id = ?
          AND ((${ROW_UNSETTLED("o")}) OR (o.synced_at IS NOT NULL AND o.synced_at >= ?))
        LIMIT 1`,
      [JOIN_REQUEST_CREATE_OP, row.conversationId, input.selfUserId, input.requestedAt],
    );
    if (ownRequest) {
      keptForOwnRequest += 1;
      continue;
    }
    // No seq: what the server says next about this row, at any higher seq, still lands.
    await deps.participantRepo.markLeftLocal(
      row.conversationId,
      input.selfUserId,
      input.leftAt,
      tx,
    );
    closed += 1;
  }
  return {
    closed,
    keptForOwnRequest,
    requestsMayBeAnswered: await ownRequestMayBeAnswered(tx, input.selfUserId, input.requestedAt),
  };
}

/**
 * Whether an own `join-request.create` of any group may have reached the server around the list's
 * read: sent at least once and not settled (a parked one included), or settled at or after the
 * call. Its answer rides the requests topic, below the tip page 0 read it at; a request tapped
 * after this device's own read and answered before the server's is on no list this device can
 * judge. Independent of the rows read before the call, on purpose. A create never sent (waiting
 * behind the profile's publish, held while the account is suspended) reached nobody, and counts
 * for nothing here — though it still keeps its own row open.
 */
async function ownRequestMayBeAnswered(
  tx: Tx,
  selfUserId: string,
  requestedAt: string,
): Promise<boolean> {
  const row = await tx.get<{ one: number }>(
    `SELECT 1 AS one FROM outbox o
      WHERE o.op = ? AND o.user_id = ?
        -- MUTATION: last_attempt_at not asked — a create never sent keeps the topic unseeded.
        AND (((${ROW_UNSETTLED("o")}) AND o.last_attempt_at IS NOT NULL)
             OR (o.synced_at IS NOT NULL AND o.synced_at >= ?))
      LIMIT 1`,
    [JOIN_REQUEST_CREATE_OP, selfUserId, requestedAt],
  );
  return Boolean(row);
}
