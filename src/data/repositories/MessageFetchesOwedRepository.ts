/**
 * The bodies of a public group's messages this device still has to fetch
 * (migration 0191).
 *
 * A feed notice says a message exists; for an archive conversation the body is
 * read by position from the conversation's history (`messages.history`), and
 * this table is what remembers that it is still to be read — across a failed
 * request, a lost connection and a restart. A DM or private group needs no row
 * here: the server's owed queue remembers it, per device.
 *
 * WHO WRITES WHAT:
 *   - the notice handler records a position, in the transaction that applies
 *     the notice (`record`), merged with every row of the conversation it
 *     touches — always as a NEW row (a new `fetch_id`), so a fetch in flight from
 *     before it can never settle it;
 *   - the fetcher settles the row it read, in the transaction that writes the
 *     history page that covered it (`settle`): deleted when the page reached its
 *     end, moved past what the page covered when it did not, and left alone when
 *     the row is no longer the one it read;
 *   - a conversation erased from this device takes nothing, and what it owed is
 *     dropped (`dropConversation`).
 */

import type { Tx } from "@/infrastructure/db";
import { mergeInto, type SeqRange } from "@/shared/seqRanges";

/** One row of `message_fetches_owed`. */
export interface OwedFetch {
  fetch_id: number;
  conversation_id: string;
  from_seq: number;
  to_seq: number;
}

/** How a page left the row it was fetched for. */
export type FetchSettlement = "settled" | "advanced" | "superseded";

type FetchTx = Pick<Tx, "getAll" | "execute">;

interface ReadHandle {
  getAllFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

const TOUCHING = `SELECT from_seq, to_seq FROM message_fetches_owed
  WHERE conversation_id = ? AND from_seq <= ? AND to_seq >= ?`;
const DELETE_TOUCHING = `DELETE FROM message_fetches_owed
  WHERE conversation_id = ? AND from_seq <= ? AND to_seq >= ?`;
const INSERT_FETCH = `INSERT INTO message_fetches_owed (conversation_id, from_seq, to_seq) VALUES (?, ?, ?)`;

/**
 * Record, inside the notice's transaction, that the body at position `seq` of
 * `conversationId` is owed a fetch. A position that is not one is a bug in the
 * caller, said as one.
 */
export async function recordOwedFetch(
  tx: FetchTx,
  conversationId: string,
  seq: number,
): Promise<void> {
  if (!Number.isSafeInteger(seq) || seq < 1) {
    throw new Error(`owed fetch for ${conversationId} is not a message position: ${seq}`);
  }
  const added: SeqRange = { from: seq, to: seq };
  // Everything that touches it, one past either end included: adjacent rows are one.
  const args = [conversationId, seq + 1, seq - 1];
  const touching = (await tx.getAll<{ from_seq: number; to_seq: number }>(TOUCHING, args)).map(
    r => ({ from: r.from_seq, to: r.to_seq }),
  );
  const { merged } = mergeInto(touching, added);
  // Always a new row, even for a position already owed: an edit notice for it
  // is newer than any page already in flight for the old row.
  await tx.execute(DELETE_TOUCHING, args);
  await tx.execute(INSERT_FETCH, [conversationId, merged.from, merged.to]);
}

/**
 * Settle `row` with a page that covered positions up to `coveredTo`, in the
 * page's transaction. Only the row as it was read: one a newer notice merged
 * since (another `fetch_id`, or moved bounds) is `superseded` and left for the
 * next run.
 */
export async function settleOwedFetch(
  tx: FetchTx,
  row: OwedFetch,
  coveredTo: number,
): Promise<FetchSettlement> {
  const same = [row.fetch_id, row.from_seq, row.to_seq];
  if (coveredTo >= row.to_seq) {
    const done = await tx.execute(
      `DELETE FROM message_fetches_owed WHERE fetch_id = ? AND from_seq = ? AND to_seq = ?`,
      same,
    );
    return done.rowsAffected > 0 ? "settled" : "superseded";
  }
  const moved = await tx.execute(
    `UPDATE message_fetches_owed SET from_seq = ?
      WHERE fetch_id = ? AND from_seq = ? AND to_seq = ?`,
    [coveredTo + 1, ...same],
  );
  return moved.rowsAffected > 0 ? "advanced" : "superseded";
}

/** A conversation erased from this device is owed nothing more. */
export async function dropOwedFetches(tx: FetchTx, conversationId: string): Promise<void> {
  await tx.execute(`DELETE FROM message_fetches_owed WHERE conversation_id = ?`, [conversationId]);
}

/**
 * Reads for the fetcher. THROUGH THE WRITE CONNECTION (`getAllFresh`): it runs
 * right after the notice's transaction committed, and a read on the read
 * connection may answer from before it.
 */
export class MessageFetchesOwedRepository {
  constructor(private readonly db: ReadHandle) {}

  /** Every conversation that is owed a fetch. */
  async conversations(): Promise<string[]> {
    const rows = await this.db.getAllFresh<{ conversation_id: string }>(
      `SELECT DISTINCT conversation_id FROM message_fetches_owed ORDER BY conversation_id`,
    );
    return rows.map(r => r.conversation_id);
  }

  /** The lowest owed row of a conversation, or null when it is owed nothing. */
  async first(conversationId: string): Promise<OwedFetch | null> {
    const rows = await this.db.getAllFresh<OwedFetch>(
      `SELECT fetch_id, conversation_id, from_seq, to_seq FROM message_fetches_owed
        WHERE conversation_id = ? ORDER BY from_seq LIMIT 1`,
      [conversationId],
    );
    return rows[0] ?? null;
  }
}
