/**
 * Local store for group sender chains (migration 0048).
 *
 * `sealed_state` is opaque here, exactly as in `RatchetSessionRepository`:
 * this class moves rows, it never opens them. Sealing lives where the wrap key
 * is, so one place in the codebase can turn a row into key material.
 *
 * THE TWO ROLES ARE RETIRED IN OPPOSITE DIRECTIONS
 *
 * `retireOwnEpochsBefore` deletes at once; a peer's retired epoch is kept
 * until nothing can still need it (`deleteRetiredPeerChain`). The
 * asymmetry is the point and it is easy to invert by accident:
 *
 *   Our own retired epoch is a liability. Discarding it on rotation is what
 *   post-compromise security MEANS here — a leaked snapshot must not
 *   still open tomorrow's messages. There is no "keep it in case someone asks
 *   again": the protocol's return path serves the RECIPIENT from the server's copy,
 *   not the sender from a local one.
 *
 *   A peer's retired epoch is an asset for as long as a message sealed under
 *   it may still arrive or is stored unopened, and deleting it then would
 *   strand exactly the messages the return path exists to rescue. After that
 *   it is a liability like ours: its chain key opens every position it never
 *   saw, so a store taken later reads whatever of that epoch is still on the
 *   server. Kept for ever (no caller ever pruned it), every chain a
 *   device was handed stayed on disk.
 *
 * "Retired here" is a stored fact, `retired_at` (migration 0160): stamped when
 * a later epoch of the same sender device is first held, by the same write.
 * Two chains never get a later epoch and are retired by the END of their sender
 * instead (migration 0162): a member whose membership ended, and a
 * device the sender's roster revoked. Their facts are read from the rows that
 * state them (`PEER_CHAIN_ENDS`), never copied onto the chain, so a re-join or a
 * second look never leaves a stamp behind that says otherwise. The rule that
 * decides the deletion lives in `prunePeerEpochs`.
 */

import { isConversationClosed } from "./conversationWipes";
import { isUserPurged } from "./purgedUsers";
import type { ReadVia, SqlArg, Tx } from "@/infrastructure/db";
import { ConcurrentStateWrite, type RowExpectation } from "./ConcurrentStateWrite";

export interface SenderKeyRow {
  conversation_id: string;
  sender_user_id: string;
  sender_device_id: string;
  epoch: number;
  sealed_state: string;
  updated_at: string;
  /** Moves on every write (migration 0061) — what our own send's save is checked against. */
  row_version: number;
}

/**
 * Why a peer chain can no longer be sent to: a LATER epoch of the same sender
 * device is held, the sender's membership of the conversation ended, or the sender's roster revokes the device.
 */
export type PeerChainEnd = "superseded" | "member-left" | "device-revoked";

/** A peer chain retired here: what `prunePeerEpochs` judges, and deletes as judged. */
export type RetiredPeerChain = Pick<
  SenderKeyRow,
  "conversation_id" | "sender_user_id" | "sender_device_id" | "epoch" | "row_version"
> & {
  /** The first of the facts that listed it, in the order above; the delete holds all of them again. */
  ended_by: PeerChainEnd;
};

interface DbHandle {
  execute: (sql: string, args?: readonly unknown[]) => Promise<{ rowsAffected: number }>;
  get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
  /** The write-handle read — see `ReadVia` and LocalDb.getFresh. */
  getFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
}

/**
 * The two ends of a sender that no later epoch announces, as SQL over a chain
 * aliased `sk` (migration 0162). Each takes its bound values in the
 * order written: `memberLeft` (selfUserId, cutoffIso), `deviceRevoked`
 * (cutoffIso).
 *
 *   - memberLeft: the sender's membership row of THAT conversation is closed by
 *     the server's word and still stands on it — `left_seq` is the row's
 *     `server_seq` at the end, so a re-join (which moves `server_seq` past it)
 *     or a local tap (which writes `left_at` and no seq) is not an end. The
 *     anchor a conversation wipe uses (conversationWipes.ts), not `left_at`.
 *     Never our own user: our membership is the wipe's, and our other devices
 *     are judged by the roster.
 *   - deviceRevoked: the sender's roster, as a verified chain walk accepted it,
 *     revokes that device (`roster_revoked_ids`, cumulative: it never undoes).
 *
 * Both are dated by when THIS device first applied the fact, on its own clock,
 * never by a time the sender or the server's payload states.
 */
const PEER_CHAIN_ENDS = {
  memberLeft: `(sk.sender_user_id != ? AND EXISTS (
      SELECT 1 FROM conversation_participants p
       WHERE p.conversation_id = sk.conversation_id AND p.user_id = sk.sender_user_id
         AND p.left_at IS NOT NULL AND p.left_seq = p.server_seq
         AND p.left_seen_at <= ?))`,
  deviceRevoked: `EXISTS (
      SELECT 1 FROM roster_revoked_ids r
       WHERE r.user_id = sk.sender_user_id AND r.device_id = sk.sender_device_id
         AND r.revoked_seen_at <= ?)`,
} as const;

export class SenderKeyRepository {
  constructor(private readonly db: DbHandle) {}

  private readOne(via: ReadVia, sql: string, args: unknown[]): Promise<SenderKeyRow | null> {
    return via === "fresh"
      ? this.db.getFresh<SenderKeyRow>(sql, args)
      : via.get<SenderKeyRow>(sql, args as SqlArg[]);
  }

  /**
   * One exact chain: a group, a sender's device, an epoch.
   *
   * `via` is REQUIRED on both chain reads, as for ratchet sessions: a chain is
   * state that each message steps, and a stale copy is not an old answer. On
   * the send side it hands back an iteration the previous send already used;
   * on the receive side, a chain the previous message in the same batch
   * already stepped. The read connection lags behind both.
   */
  async find(
    conversationId: string,
    senderUserId: string,
    senderDeviceId: string,
    epoch: number,
    via: ReadVia,
  ): Promise<SenderKeyRow | null> {
    return this.readOne(
      via,
      `SELECT conversation_id, sender_user_id, sender_device_id, epoch, sealed_state, updated_at,
              row_version
         FROM sender_keys
        WHERE conversation_id = ? AND sender_user_id = ? AND sender_device_id = ? AND epoch = ?`,
      [conversationId, senderUserId, senderDeviceId, epoch],
    );
  }

  /**
   * The newest chain we hold for one sender in one group.
   *
   * Used for OUR OWN key on the send path. Highest epoch rather than "the one
   * flagged current", because a flag is a second source of truth that can
   * disagree with the rows it describes; the epoch already orders them.
   */
  async findCurrent(
    conversationId: string,
    senderUserId: string,
    senderDeviceId: string,
    via: ReadVia,
  ): Promise<SenderKeyRow | null> {
    return this.readOne(
      via,
      `SELECT conversation_id, sender_user_id, sender_device_id, epoch, sealed_state, updated_at,
              row_version
         FROM sender_keys
        WHERE conversation_id = ? AND sender_user_id = ? AND sender_device_id = ?
        ORDER BY epoch DESC
        LIMIT 1`,
      [conversationId, senderUserId, senderDeviceId],
    );
  }

  /**
   * Write a chain back after a message was sent or read.
   *
   * Runs inside the caller's transaction on purpose: the chain and whatever
   * the message did to the rest of the database have to land together, for the
   * same reason a ratchet session does — a chain saved without its message
   * re-spends a key, a message saved without its chain is readable twice.
   */
  /**
   * Write a chain back. `expected` is set by OUR OWN send (migration 0061):
   * the version it loaded, or "absent" for a freshly minted epoch — two sends
   * that stepped the same state must not both land. A receive omits it: it
   * reads and writes a peer's chain inside one transaction.
   */
  async save(
    row: Omit<SenderKeyRow, "row_version">,
    tx: Tx,
    expected?: RowExpectation,
  ): Promise<void> {
    // Tombstone: a peer's chain for a conversation erased from this
    // device is not kept. Our own send (`expected` set) cannot reach one — the
    // conversation is gone from the app.
    if (expected === undefined && (await isConversationClosed(tx, row.conversation_id))) return;
    // The vanish tombstone: a chain handed over by an
    // account that is gone — a distribution still in the mailbox, replayed after
    // the purge — is not learnt again. Our own send (`expected` set) is never a
    // purged account's.
    if (expected === undefined && (await isUserPurged(tx, row.sender_user_id))) return;
    const args = [
      row.conversation_id,
      row.sender_user_id,
      row.sender_device_id,
      row.epoch,
      row.sealed_state,
      row.updated_at,
    ];
    if (expected === undefined) {
      await tx.execute(
        `INSERT INTO sender_keys
           (conversation_id, sender_user_id, sender_device_id, epoch, sealed_state, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(conversation_id, sender_user_id, sender_device_id, epoch) DO UPDATE SET
           sealed_state = excluded.sealed_state,
           updated_at   = excluded.updated_at,
           row_version  = sender_keys.row_version + 1`,
        args,
      );
      // RETIRED HERE, in the write that makes it so: every epoch of
      // this sender device below the newest one held. Both orders land here —
      // a successor arriving stamps the epochs under it, an older epoch landing
      // late (a pull that brings both) is stamped as it is written. Set once:
      // an epoch does not stop being superseded, and moving the stamp later
      // would only ever delay a prune, moving it earlier would hurry one.
      await tx.execute(
        `UPDATE sender_keys SET retired_at = ?
          WHERE conversation_id = ? AND sender_user_id = ? AND sender_device_id = ?
            AND retired_at IS NULL
            AND epoch < (SELECT MAX(epoch) FROM sender_keys
                          WHERE conversation_id = ? AND sender_user_id = ?
                            AND sender_device_id = ?)`,
        [
          row.updated_at,
          row.conversation_id,
          row.sender_user_id,
          row.sender_device_id,
          row.conversation_id,
          row.sender_user_id,
          row.sender_device_id,
        ],
      );
      return;
    }
    const result =
      expected === "absent"
        ? await tx.execute(
            `INSERT OR IGNORE INTO sender_keys
               (conversation_id, sender_user_id, sender_device_id, epoch, sealed_state, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
            args,
          )
        : await tx.execute(
            `UPDATE sender_keys SET sealed_state = ?, updated_at = ?, row_version = row_version + 1
              WHERE conversation_id = ? AND sender_user_id = ? AND sender_device_id = ?
                AND epoch = ? AND row_version = ?`,
            [
              row.sealed_state,
              row.updated_at,
              row.conversation_id,
              row.sender_user_id,
              row.sender_device_id,
              row.epoch,
              expected.version,
            ],
          );
    if (result.rowsAffected === 0) {
      throw new ConcurrentStateWrite(`sender chain ${row.conversation_id} epoch ${row.epoch}`);
    }
  }

  /**
   * The highest epoch this device minted in a conversation it has since erased
   * (migration 0091), or 0. A chain minted after a re-join starts above it: the
   * other members still hold the old one, and an epoch they have seen again
   * reads to them as a replay.
   */
  async ownEpochFloor(conversationId: string, selfDeviceId: string, via: ReadVia): Promise<number> {
    const sql = `SELECT epoch FROM own_sender_epoch_floor
                  WHERE conversation_id = ? AND sender_device_id = ?`;
    const args = [conversationId, selfDeviceId];
    const row =
      via === "fresh"
        ? await this.db.getFresh<{ epoch: number }>(sql, args)
        : await via.get<{ epoch: number }>(sql, args as SqlArg[]);
    return row?.epoch ?? 0;
  }

  /**
   * A rotation of this device's own chain owed in a conversation (local 0238): a
   * departure, a co-member's device revocation or a block made the key in use one a person
   * who must not read on may hold. The next send mints a new epoch whatever its age; the mint
   * clears the mark (`clearRotationOwed`, in the mint's transaction).
   */
  async markRotationOwed(
    conversationId: string,
    reason: string,
    atMs: number,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `INSERT INTO sender_key_rotation_owed (conversation_id, reason, owed_at_ms)
       VALUES (?, ?, ?)
       ON CONFLICT(conversation_id) DO UPDATE SET reason = excluded.reason,
         owed_at_ms = excluded.owed_at_ms`,
      [conversationId, reason, atMs],
    );
  }

  /** The rotation owed in a conversation, or null. */
  async rotationOwed(
    conversationId: string,
    via: ReadVia,
  ): Promise<{ reason: string; owedAtMs: number } | null> {
    const sql = `SELECT reason, owed_at_ms FROM sender_key_rotation_owed WHERE conversation_id = ?`;
    const row =
      via === "fresh"
        ? await this.db.getFresh<{ reason: string; owed_at_ms: number }>(sql, [conversationId])
        : await via.get<{ reason: string; owed_at_ms: number }>(sql, [conversationId]);
    return row ? { reason: row.reason, owedAtMs: row.owed_at_ms } : null;
  }

  async clearRotationOwed(conversationId: string, tx: Tx): Promise<void> {
    await tx.execute(`DELETE FROM sender_key_rotation_owed WHERE conversation_id = ?`, [
      conversationId,
    ]);
  }

  /**
   * Discard OUR OWN epochs below `keepFrom` — the act that makes rotation mean
   * something. Called with the new epoch the moment one is minted.
   */
  async retireOwnEpochsBefore(
    conversationId: string,
    selfUserId: string,
    selfDeviceId: string,
    keepFrom: number,
    tx: Tx,
  ): Promise<number> {
    const result = await tx.execute(
      `DELETE FROM sender_keys
        WHERE conversation_id = ? AND sender_user_id = ? AND sender_device_id = ? AND epoch < ?`,
      [conversationId, selfUserId, selfDeviceId, keepFrom],
    );
    return result.rowsAffected;
  }

  /**
   * The PEER chains retired here, and quiet, since `cutoffIso` — the candidates
   * of `prunePeerEpochs`. By key and stamp only: the row is
   * never opened to decide it, as `latestEpochFor` never opens one to decide
   * `retired-epoch`.
   *
   * Two stamps on the chain, because they answer different questions:
   * `retired_at` is when the epoch stopped being this sender's newest here,
   * `updated_at` the last time it opened a message (a straggler after
   * retirement moves it, and keeps the keys that open walked past for their own
   * `SKIP_TTL`). The end of the sender is a third fact, read from the row that
   * states it (`PEER_CHAIN_ENDS`), and dated the same way: it ended, as this
   * device knows, at or before the cutoff.
   */
  async listRetiredPeerChains(
    selfUserId: string,
    selfDeviceId: string,
    cutoffIso: string,
    tx: Tx,
  ): Promise<RetiredPeerChain[]> {
    return tx.getAll<RetiredPeerChain>(
      `SELECT sk.conversation_id, sk.sender_user_id, sk.sender_device_id, sk.epoch, sk.row_version,
              CASE
                WHEN sk.retired_at IS NOT NULL AND sk.retired_at <= ? THEN 'superseded'
                WHEN ${PEER_CHAIN_ENDS.memberLeft} THEN 'member-left'
                ELSE 'device-revoked'
              END AS ended_by
         FROM sender_keys sk
        WHERE sk.updated_at <= ?
          AND NOT (sk.sender_user_id = ? AND sk.sender_device_id = ?)
          AND (
            (sk.retired_at IS NOT NULL AND sk.retired_at <= ?)
            OR ${PEER_CHAIN_ENDS.memberLeft}
            OR ${PEER_CHAIN_ENDS.deviceRevoked}
          )
        ORDER BY sk.conversation_id, sk.sender_user_id, sk.sender_device_id, sk.epoch`,
      [
        // In the order the statement reads them: the CASE (superseded, then
        // member-left), the quiet chain, our own device, then the WHERE's three
        // ends.
        cutoffIso,
        selfUserId,
        cutoffIso,
        cutoffIso,
        selfUserId,
        selfDeviceId,
        cutoffIso,
        selfUserId,
        cutoffIso,
        cutoffIso,
      ],
    );
  }

  /**
   * Delete one retired PEER chain, exactly as it was judged.
   *
   * Every fact the judgement rested on is held again in the statement, so a
   * write between the judgement and this one deletes nothing: the version it
   * was read at (a straggler opened on it meanwhile moves it), the chain's own
   * stamp against the cutoff, and ONE of the three ends still standing — a
   * LATER epoch of the same sender device still held, so a sender device's
   * newest chain is never deleted on a stamp alone; the sender's membership
   * still ended at the very seq it was (a re-join has moved the row past it);
   * the device still revoked — and never one of our own. Returns whether it went.
   */
  async deleteRetiredPeerChain(
    chain: RetiredPeerChain,
    self: { userId: string; deviceId: string },
    cutoffIso: string,
    tx: Tx,
  ): Promise<boolean> {
    const result = await tx.execute(
      `DELETE FROM sender_keys AS sk
        WHERE sk.conversation_id = ? AND sk.sender_user_id = ? AND sk.sender_device_id = ?
          AND sk.epoch = ?
          AND sk.row_version = ?
          AND sk.updated_at <= ?
          AND NOT (sk.sender_user_id = ? AND sk.sender_device_id = ?)
          AND (
            (sk.retired_at IS NOT NULL AND sk.retired_at <= ? AND EXISTS (
              SELECT 1 FROM sender_keys later
               WHERE later.conversation_id = sk.conversation_id
                 AND later.sender_user_id = sk.sender_user_id
                 AND later.sender_device_id = sk.sender_device_id
                 AND later.epoch > sk.epoch))
            OR ${PEER_CHAIN_ENDS.memberLeft}
            OR ${PEER_CHAIN_ENDS.deviceRevoked}
          )`,
      [
        chain.conversation_id,
        chain.sender_user_id,
        chain.sender_device_id,
        chain.epoch,
        chain.row_version,
        cutoffIso,
        self.userId,
        self.deviceId,
        cutoffIso,
        self.userId,
        cutoffIso,
        cutoffIso,
      ],
    );
    return result.rowsAffected === 1;
  }

  /**
   * Which PEER chains exist, by key only — for the sweep that retires kept
   * message keys past their age. Rows are re-read inside
   * the sweep's own transactions; this only says where to look.
   */
  async listPeerChainKeys(
    selfUserId: string,
    selfDeviceId: string,
  ): Promise<
    Array<Pick<SenderKeyRow, "conversation_id" | "sender_user_id" | "sender_device_id" | "epoch">>
  > {
    return this.db.getAll(
      `SELECT conversation_id, sender_user_id, sender_device_id, epoch FROM sender_keys
        WHERE NOT (sender_user_id = ? AND sender_device_id = ?)`,
      [selfUserId, selfDeviceId],
    );
  }

  /** The conversations this device has minted an own chain for (the re-hand reconcile's list). */
  async listOwnConversationIds(selfUserId: string, selfDeviceId: string): Promise<string[]> {
    const rows = await this.db.getAll<{ conversation_id: string }>(
      `SELECT DISTINCT conversation_id FROM sender_keys
        WHERE sender_user_id = ? AND sender_device_id = ?`,
      [selfUserId, selfDeviceId],
    );
    return rows.map(r => r.conversation_id);
  }

  /** Every chain we hold for a group — the fan-out needs to know who it has. */
  async listForConversation(conversationId: string): Promise<SenderKeyRow[]> {
    return this.db.getAll<SenderKeyRow>(
      `SELECT conversation_id, sender_user_id, sender_device_id, epoch, sealed_state, updated_at,
              row_version
         FROM sender_keys
        WHERE conversation_id = ?
        ORDER BY sender_user_id, sender_device_id, epoch`,
      [conversationId],
    );
  }
}
