/**
 * The local copy of a group's member-signed state chain.
 *
 * VERIFIED LINKS ONLY. Nothing writes here until the signature and the chaining
 * have been checked, so a row in this table is a link this device confirmed
 * rather than one the gateway served. A cache that also held unverified links
 * would need every reader to remember which kind it was looking at, and the one
 * that forgets is the one that shows a green indicator for a group it never
 * checked.
 *
 * Links are IMMUTABLE once stored — the primary key is (conversation_id, seq)
 * and there is no update path. A link that changes is a different link, and the
 * chain would notice: its hash feeds the next link's `prev_state_hash`.
 */

import type { Tx } from "@/infrastructure/db";
import { isConversationClosed } from "./conversationWipes";

interface DbHandle {
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
  getAllFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

interface GroupStateLinkRow {
  conversation_id: string;
  seq: number;
  link_blob: string;
  author_user_id: string;
  author_sig: string;
  created_at: string;
}

export class GroupStateRepository {
  constructor(private readonly db: DbHandle) {}

  /** The whole chain in order, which is the only order it can be verified in. */
  async findChain(conversationId: string): Promise<GroupStateLinkRow[]> {
    return this.db.getAll<GroupStateLinkRow>(
      `SELECT * FROM group_state_links WHERE conversation_id = ? ORDER BY seq ASC`,
      [conversationId],
    );
  }

  /**
   * The whole chain as committed, through the WRITE connection: for a
   * reader deciding what to store next, which must not judge from a read
   * connection behind a link just stored (`recordOwnAdmissionLink`).
   */
  async findChainFresh(conversationId: string): Promise<GroupStateLinkRow[]> {
    return this.db.getAllFresh<GroupStateLinkRow>(
      `SELECT * FROM group_state_links WHERE conversation_id = ? ORDER BY seq ASC`,
      [conversationId],
    );
  }

  /**
   * Store a verified link.
   *
   * `DO NOTHING` on conflict: a position is claimed once, and a second link
   * offering different content for a position we already hold is a fork, which
   * is a finding for the caller to surface — never something to resolve here by
   * picking a winner.
   */
  async append(row: GroupStateLinkRow, tx: Tx): Promise<void> {
    // Tombstone: nothing is stored for a conversation erased here.
    if (await isConversationClosed(tx, row.conversation_id)) return;
    await tx.execute(
      `INSERT INTO group_state_links
         (conversation_id, seq, link_blob, author_user_id, author_sig, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(conversation_id, seq) DO NOTHING`,
      [
        row.conversation_id,
        row.seq,
        row.link_blob,
        row.author_user_id,
        row.author_sig,
        row.created_at,
      ],
    );
  }

  /**
   * Store the verified links of one chain that this device does not hold yet —
   * those past its newest — after checking that the ones it does hold are the
   * same. One tombstone check for the batch, not one per link.
   *
   * A refresh used to re-store the WHOLE chain every time: two statements per
   * link, each a no-op for every link already held, all under the write lock.
   * On a phone in the background that was 10 s for eleven links, with other
   * writes queued behind it.
   *
   * THE HELD POSITIONS ARE COMPARED, NOT SKIPPED. Every
   * held link is one the gateway served and this device verified; a gateway
   * that now serves a different link at a held position is telling two
   * histories. Skipping the positions already held would adopt the rest of the
   * other history on top of ours, silently. A difference is named (`forkedAt`)
   * and nothing is written.
   */
  async appendNew(
    conversationId: string,
    rows: GroupStateLinkRow[],
    tx: Tx,
  ): Promise<{ stored: number; forkedAt: number | null }> {
    if (rows.length === 0) return { stored: 0, forkedAt: null };
    if (await isConversationClosed(tx, conversationId)) return { stored: 0, forkedAt: null };
    for (const row of rows) {
      if (row.conversation_id !== conversationId) {
        throw new Error("GroupStateRepository.appendNew: a link of another chain");
      }
    }
    const held = await tx.getAll<{ seq: number; link_blob: string; author_sig: string }>(
      `SELECT seq, link_blob, author_sig FROM group_state_links WHERE conversation_id = ?`,
      [conversationId],
    );
    const heldAt = new Map(held.map(h => [h.seq, h]));
    for (const row of rows) {
      const mine = heldAt.get(row.seq);
      if (mine && (mine.link_blob !== row.link_blob || mine.author_sig !== row.author_sig)) {
        return { stored: 0, forkedAt: row.seq };
      }
    }
    let stored = 0;
    for (const row of rows) {
      if (heldAt.has(row.seq)) continue;
      await tx.execute(
        `INSERT INTO group_state_links
           (conversation_id, seq, link_blob, author_user_id, author_sig, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(conversation_id, seq) DO NOTHING`,
        [
          row.conversation_id,
          row.seq,
          row.link_blob,
          row.author_user_id,
          row.author_sig,
          row.created_at,
        ],
      );
      stored += 1;
    }
    return { stored, forkedAt: null };
  }
}
