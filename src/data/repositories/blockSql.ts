/**
 * The block tables (migration 0185) and the statements BlockRepository writes
 * them through, spelled out per kind so db-lint checks every one against the
 * schema.
 *
 * A block is ONE row per (owner, target): no id, no tombstone. Every statement
 * names the pair, as the server's do (oramahost/blocksql.go).
 */

import type { Tx } from "@/infrastructure/db";
import type { BlockKind } from "./BlockRepository";

/** The statements one kind's table is written through. */
interface KindSql {
  /** The pair's row, for the one who owns it. Args: owner, target. */
  find: string;
  /** A block this device just made, before the server has it. */
  addIntent: string;
  /** Remove the pair's row. Args: owner, target. */
  remove: string;
  /** Remove the pair's row when it is this device's unanswered intent. */
  removeIntent: string;
  /** The server holds the pair blocked, at a seq (or none: another's block of this user). */
  applyActive: string;
  /** The server answered this device's own block: stamp its seq on the intent. */
  stampOwn: string;
  /** The server holds the pair unblocked at a seq: only a row older than it goes. */
  removeOlderThan: string;
  /** Remove the pair's row the server no longer holds. */
  forget: string;
  /**
   * The outbox op `op` for the pair is on its way: PENDING, INFLIGHT, or FAILED
   * only for want of attempts (terminal = 0 — the next boot sends it again).
   * Args: op, owner, target.
   */
  carried: string;
  /** `carried`, and SYNCED too: answered, but what it settles here may not have landed. */
  carriedOrSettling: string;
}

export const BLOCK_SQL: Record<BlockKind, KindSql> = {
  USER: {
    find: `SELECT server_seq FROM user_blocks WHERE blocker_user_id = ? AND blocked_user_id = ?`,
    addIntent: `INSERT INTO user_blocks (blocker_user_id, blocked_user_id, blocked_at, server_seq)
                VALUES (?, ?, ?, NULL)`,
    remove: `DELETE FROM user_blocks WHERE blocker_user_id = ? AND blocked_user_id = ?`,
    removeIntent: `DELETE FROM user_blocks
                   WHERE blocker_user_id = ? AND blocked_user_id = ? AND server_seq IS NULL`,
    applyActive: `INSERT INTO user_blocks (blocker_user_id, blocked_user_id, blocked_at, server_seq)
                  VALUES (?, ?, ?, ?)
                  ON CONFLICT(blocker_user_id, blocked_user_id) DO UPDATE SET
                    blocked_at = excluded.blocked_at, server_seq = excluded.server_seq
                  WHERE user_blocks.server_seq IS NULL
                     OR excluded.server_seq > user_blocks.server_seq`,
    stampOwn: `UPDATE user_blocks SET server_seq = ?
               WHERE blocker_user_id = ? AND blocked_user_id = ?
                 AND (server_seq IS NULL OR server_seq < ?)`,
    removeOlderThan: `DELETE FROM user_blocks
                      WHERE blocker_user_id = ? AND blocked_user_id = ?
                        AND server_seq IS NOT NULL AND server_seq < ?`,
    forget: `DELETE FROM user_blocks WHERE blocker_user_id = ? AND blocked_user_id = ?`,
    carried: `SELECT 1 AS c FROM outbox
                WHERE op = ? AND (status IN ('PENDING', 'INFLIGHT') OR (status = 'FAILED' AND terminal = 0))
                  AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.blocker_user_id') END = ?
                  AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.blocked_user_id') END = ?
                LIMIT 1`,
    carriedOrSettling: `SELECT 1 AS c FROM outbox
                WHERE op = ? AND (status IN ('PENDING', 'INFLIGHT', 'SYNCED') OR (status = 'FAILED' AND terminal = 0))
                  AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.blocker_user_id') END = ?
                  AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.blocked_user_id') END = ?
                LIMIT 1`,
  },
  GROUP: {
    find: `SELECT server_seq FROM group_blocks WHERE user_id = ? AND conversation_id = ?`,
    addIntent: `INSERT INTO group_blocks (user_id, conversation_id, blocked_at, server_seq)
                VALUES (?, ?, ?, NULL)`,
    remove: `DELETE FROM group_blocks WHERE user_id = ? AND conversation_id = ?`,
    removeIntent: `DELETE FROM group_blocks
                   WHERE user_id = ? AND conversation_id = ? AND server_seq IS NULL`,
    applyActive: `INSERT INTO group_blocks (user_id, conversation_id, blocked_at, server_seq)
                  VALUES (?, ?, ?, ?)
                  ON CONFLICT(user_id, conversation_id) DO UPDATE SET
                    blocked_at = excluded.blocked_at, server_seq = excluded.server_seq
                  WHERE group_blocks.server_seq IS NULL
                     OR excluded.server_seq > group_blocks.server_seq`,
    stampOwn: `UPDATE group_blocks SET server_seq = ?
               WHERE user_id = ? AND conversation_id = ?
                 AND (server_seq IS NULL OR server_seq < ?)`,
    removeOlderThan: `DELETE FROM group_blocks
                      WHERE user_id = ? AND conversation_id = ?
                        AND server_seq IS NOT NULL AND server_seq < ?`,
    forget: `DELETE FROM group_blocks WHERE user_id = ? AND conversation_id = ?`,
    carried: `SELECT 1 AS c FROM outbox
                WHERE op = ? AND (status IN ('PENDING', 'INFLIGHT') OR (status = 'FAILED' AND terminal = 0))
                  AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.user_id') END = ?
                  AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.conversation_id') END = ?
                LIMIT 1`,
    carriedOrSettling: `SELECT 1 AS c FROM outbox
                WHERE op = ? AND (status IN ('PENDING', 'INFLIGHT', 'SYNCED') OR (status = 'FAILED' AND terminal = 0))
                  AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.user_id') END = ?
                  AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.conversation_id') END = ?
                LIMIT 1`,
  },
};

/** Every block naming `userId`, either way — a vanished account (account.vanished,
 *  or this device's own vanish). */
export async function purgeBlocksOf(tx: Tx, userId: string): Promise<void> {
  await tx.execute(`DELETE FROM user_blocks WHERE blocker_user_id = ? OR blocked_user_id = ?`, [
    userId,
    userId,
  ]);
  await tx.execute(`DELETE FROM group_blocks WHERE user_id = ?`, [userId]);
  await tx.execute(`DELETE FROM call_blocks WHERE blocker_user_id = ? OR blocked_user_id = ?`, [
    userId,
    userId,
  ]);
}
