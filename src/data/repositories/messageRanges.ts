/**
 * What this device holds of each conversation, as contiguous seq ranges
 * (migration 0176). The algebra is `src/shared/seqRanges.ts`;
 * this file is where it meets the table, always inside the caller's
 * transaction — the one that writes or removes the rows the ranges describe.
 *
 * WHO WRITES WHAT:
 *   - every writer of a message row claims the row's own position
 *     (`claimHeldPosition`, from `MessageRepository.upsertFromSync` and
 *     `markSent`): a position that holds a row is trivially held, so no held
 *     row is ever outside a range;
 *   - every writer that can prove an INTERVAL claims it (`claimMessageRange`):
 *     a sync page on the conversation topic from its cursor, the snapshot and a
 *     history page from the interval the server states it covered;
 *   - every remover of rows releases their positions (`releaseMessageSeqs`), so
 *     a range never claims a row that is gone, and an erase drops the
 *     conversation's ranges whole (`dropMessageRanges`).
 *
 * `tests/specs/message-ranges-writers.test.ts` holds every writer of `messages`
 * to this list.
 */

import type { Tx } from "@/infrastructure/db";
import { mergeInto, subtract, type SeqRange } from "@/shared/seqRanges";
import { conversationClosedIn, type DepositStanding } from "./depositStanding";

/** One row of `message_ranges`. */
export interface MessageRangeRow {
  conversation_id: string;
  from_seq: number;
  to_seq: number;
}

type RangeTx = Pick<Tx, "get" | "getAll" | "execute">;

const TOUCHING = `SELECT from_seq, to_seq FROM message_ranges
  WHERE conversation_id = ? AND from_seq <= ? AND to_seq >= ?`;
const DELETE_TOUCHING = `DELETE FROM message_ranges
  WHERE conversation_id = ? AND from_seq <= ? AND to_seq >= ?`;
const INSERT_RANGE = `INSERT INTO message_ranges (conversation_id, from_seq, to_seq) VALUES (?, ?, ?)`;

function toRange(row: { from_seq: number; to_seq: number }): SeqRange {
  return { from: row.from_seq, to: row.to_seq };
}

/** A claim that is not an interval of positions is a bug in its writer, said as one. */
function assertInterval(conversationId: string, from: number, to: number): void {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < from) {
    throw new Error(
      `message range claim for ${conversationId} is not an interval of positions: [${from}, ${to}]`,
    );
  }
}

async function writeClaim(tx: RangeTx, conversationId: string, added: SeqRange): Promise<void> {
  // Everything that touches the claim, i.e. one past either end included:
  // adjacent ranges are one range.
  const args = [conversationId, added.to + 1, added.from - 1];
  const touching = (await tx.getAll<{ from_seq: number; to_seq: number }>(TOUCHING, args)).map(
    toRange,
  );
  const { merged } = mergeInto(touching, added);
  // Already held whole: one read, no write. The common case — a row of a page
  // whose interval was claimed first, or a delivery seen before.
  if (touching.length === 1 && touching[0].from === merged.from && touching[0].to === merged.to) {
    return;
  }
  await tx.execute(DELETE_TOUCHING, args);
  await tx.execute(INSERT_RANGE, [conversationId, merged.from, merged.to]);
}

/**
 * Claim that every message of the conversation in [fromSeq, toSeq] that this
 * device keeps is held, merged with every range it touches. For a writer that
 * PROVED the interval — never for one that merely hopes it.
 *
 * Nothing for a conversation erased from this device: its rows are
 * refused, so it holds nothing, and a range would outlive the erase.
 */
export async function claimMessageRange(
  tx: RangeTx,
  conversationId: string,
  fromSeq: number,
  toSeq: number,
  /** The facts the deposit's transaction already read (`DepositStanding`), when in one. */
  standing?: DepositStanding,
): Promise<void> {
  assertInterval(conversationId, fromSeq, toSeq);
  if (await conversationClosedIn(tx, conversationId, standing)) return;
  await writeClaim(tx, conversationId, { from: fromSeq, to: toSeq });
}

/**
 * Claim the position of a row the caller has just written. For the writer of
 * the row itself, which has already refused a conversation that is closed —
 * so it is not asked again here.
 */
export async function claimHeldPosition(
  tx: RangeTx,
  conversationId: string,
  createdSeq: number,
): Promise<void> {
  assertInterval(conversationId, createdSeq, createdSeq);
  await writeClaim(tx, conversationId, { from: createdSeq, to: createdSeq });
}

/**
 * The positions of rows about to be deleted are no longer held: each range
 * that holds one is split around it. Called BEFORE the delete, with the rows'
 * positions; a row with no position (an unsent message of ours) holds none.
 */
export async function releaseMessageSeqs(
  tx: RangeTx,
  dead: ReadonlyArray<{ conversation_id: string; created_seq: number | null }>,
): Promise<void> {
  const byConversation = new Map<string, number[]>();
  for (const d of dead) {
    if (d.created_seq == null) continue;
    const seqs = byConversation.get(d.conversation_id) ?? [];
    seqs.push(d.created_seq);
    byConversation.set(d.conversation_id, seqs);
  }
  for (const [conversationId, seqs] of byConversation) {
    const lo = Math.min(...seqs);
    const hi = Math.max(...seqs);
    const args = [conversationId, hi, lo];
    const hit = (await tx.getAll<{ from_seq: number; to_seq: number }>(TOUCHING, args))
      .map(toRange)
      // TOUCHING is "overlaps or is adjacent to [lo, hi]"; only a range that
      // holds one of the positions is cut.
      .filter(r => seqs.some(s => r.from <= s && s <= r.to));
    if (hit.length === 0) continue;
    for (const r of hit) {
      await tx.execute(
        `DELETE FROM message_ranges WHERE conversation_id = ? AND from_seq = ? AND to_seq = ?`,
        [conversationId, r.from, r.to],
      );
      for (const piece of subtract(r, seqs)) {
        await tx.execute(INSERT_RANGE, [conversationId, piece.from, piece.to]);
      }
    }
  }
}

/** A conversation erased from this device holds nothing: its ranges go whole. */
export async function dropMessageRanges(tx: RangeTx, conversationId: string): Promise<void> {
  await tx.execute(`DELETE FROM message_ranges WHERE conversation_id = ?`, [conversationId]);
}

/** The SQL that drops a conversation's ranges, for erasers that run statement lists. */
export const DROP_MESSAGE_RANGES_SQL = `DELETE FROM message_ranges WHERE conversation_id = ?`;

interface ReadHandle {
  getAllFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
  getFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
}

/** What the chat needs to choose its window: the ranges and the live cursor. */
export interface ConversationTimeline {
  ranges: SeqRange[];
  /** This device's sync cursor on `conversation/<id>`; 0 when it has none. */
  cursor: number;
}

/**
 * Reads for the chat window. THROUGH THE WRITE CONNECTION (`getAllFresh`): the
 * window is decided from these right after a fill or a jump wrote them, and a
 * read on the read connection may answer from before the write — or join an
 * identical read already in flight (single-flight) — and decide the window
 * from ranges that no longer stand. One indexed read per window
 * read; the rows themselves are read on the read connection, and a row that
 * lags there is patched in by its own emit.
 */
export class MessageRangeRepository {
  constructor(private readonly db: ReadHandle) {}

  /**
   * ONE statement, so the ranges and the cursor are one snapshot: the sync
   * writes both in one transaction, and two reads could see a cursor that has
   * moved past a range not yet extended — a boundary drawn for a beat under
   * the newest messages.
   */
  async timeline(conversationId: string): Promise<ConversationTimeline> {
    const rows = await this.db.getAllFresh<{
      last_seq: number | null;
      from_seq: number | null;
      to_seq: number | null;
    }>(
      `SELECT s.last_seq, r.from_seq, r.to_seq
         FROM (SELECT ? AS cid) q
         LEFT JOIN local_sync_state s ON s.topic = 'conversation/' || q.cid
         LEFT JOIN message_ranges r ON r.conversation_id = q.cid
        ORDER BY r.from_seq`,
      [conversationId],
    );
    const ranges: SeqRange[] = [];
    for (const r of rows) {
      if (r.from_seq != null && r.to_seq != null) ranges.push({ from: r.from_seq, to: r.to_seq });
    }
    return { ranges, cursor: rows[0]?.last_seq ?? 0 };
  }

  /**
   * The position `count` undeleted messages below `below` (exclusive), not under `floor`; null
   * when fewer than `count` lie between them. Read with the timeline, on the same handle (the
   * chat window's, ahead of the write lane's queue), so the window is sized from what
   * has committed by now, as its ranges are.
   */
  async positionBelow(
    conversationId: string,
    below: number,
    floor: number,
    count: number,
  ): Promise<number | null> {
    const row = await this.db.getFresh<{ created_seq: number }>(
      `SELECT created_seq FROM messages
       WHERE conversation_id = ? AND deleted_at IS NULL
         AND created_seq < ? AND created_seq >= ?
       ORDER BY created_seq DESC
       LIMIT 1 OFFSET ?`,
      [conversationId, below, floor, count - 1],
    );
    return row?.created_seq ?? null;
  }

  /** `positionBelow` upwards: `count` messages above `above`, not over `ceiling`. */
  async positionAbove(
    conversationId: string,
    above: number,
    ceiling: number,
    count: number,
  ): Promise<number | null> {
    const row = await this.db.getFresh<{ created_seq: number }>(
      `SELECT created_seq FROM messages
       WHERE conversation_id = ? AND deleted_at IS NULL
         AND created_seq > ? AND created_seq <= ?
       ORDER BY created_seq ASC
       LIMIT 1 OFFSET ?`,
      [conversationId, above, ceiling, count - 1],
    );
    return row?.created_seq ?? null;
  }
}

const CONVERSATION_TOPIC = "conversation/";

/** The conversation a `conversation/<id>` topic is the home of, or null for any other topic. */
export function conversationOfTopic(topic: string): string | null {
  if (!topic.startsWith(CONVERSATION_TOPIC)) return null;
  const id = topic.slice(CONVERSATION_TOPIC.length);
  return id.length > 0 && !id.includes("/") ? id : null;
}
