/**
 * The message keys an author handed this device for messages that waited behind a re-handed
 * chain (local 0298), and the record of each message number a want named and whether
 * the author answered it (`group_key_want_numbers`, local 0299). What the author answers is per
 * NUMBER: a chain-level mark refused messages no want had named.
 *
 * A key is ONE-SHOT: it opens one message, verified under the HELD chain's signing key, and is
 * deleted in the transaction that opened it (`remove`). Keys nothing used are pruned with the held
 * deposits' 30-day bound (`DEPOSITS_WAITING.expireAfterMs`). The key rests sealed under this
 * device's own wrap key; the caller seals and opens it.
 */

import type { Tx } from "@/infrastructure/db";

/** One sender device's chain of one epoch, in one group (or room). */
export interface KeyChainRef {
  groupId: string;
  senderUserId: string;
  senderDeviceId: string;
  epoch: number;
}

export interface OneShotKeyRow {
  sealed_key: string;
  signing_public: string;
}

const CHAIN = `group_id = ? AND sender_user_id = ? AND sender_device_id = ? AND epoch = ?`;
/** The same chain in the want tables (`group_key_wants`, `group_key_want_numbers`). */
const WANT_CHAIN =
  "conversation_id = ? AND sender_user_id = ? AND sender_device_id = ? AND epoch = ?";
const chainArgs = (c: KeyChainRef) => [c.groupId, c.senderUserId, c.senderDeviceId, c.epoch];

export class GroupMessageOneShotKeyRepository {
  /** Store one key (a later answer for the same message replaces it). */
  async put(
    tx: Tx,
    chain: KeyChainRef,
    key: { messageNumber: number; sealedKey: string; signingPublic: string },
    nowMs: number,
  ): Promise<void> {
    await tx.execute(
      `INSERT INTO group_message_one_shot_keys
         (group_id, sender_user_id, sender_device_id, epoch, message_number, sealed_key,
          signing_public, stored_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(group_id, sender_user_id, sender_device_id, epoch, message_number)
       DO UPDATE SET sealed_key = excluded.sealed_key, signing_public = excluded.signing_public,
                     stored_ms = excluded.stored_ms`,
      [...chainArgs(chain), key.messageNumber, key.sealedKey, key.signingPublic, nowMs],
    );
  }

  /** How many keys this device holds of one chain: what bounds the keys it was not asked for. */
  async countOf(tx: Tx, chain: KeyChainRef): Promise<number> {
    const row = await tx.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM group_message_one_shot_keys WHERE ${CHAIN}`,
      chainArgs(chain),
    );
    return row?.n ?? 0;
  }

  async find(tx: Tx, chain: KeyChainRef, messageNumber: number): Promise<OneShotKeyRow | null> {
    return tx.get<OneShotKeyRow>(
      `SELECT sealed_key, signing_public FROM group_message_one_shot_keys
        WHERE ${CHAIN} AND message_number = ?`,
      [...chainArgs(chain), messageNumber],
    );
  }

  /** Used (opened its message, or refused for good): gone. */
  async remove(tx: Tx, chain: KeyChainRef, messageNumber: number): Promise<void> {
    await tx.execute(
      `DELETE FROM group_message_one_shot_keys WHERE ${CHAIN} AND message_number = ?`,
      [...chainArgs(chain), messageNumber],
    );
  }

  /**
   * Keys stored, and numbers asked, before `cutoffMs` (the held deposits' bound): nothing they
   * open or judge still waits.
   */
  async pruneBefore(tx: Tx, cutoffMs: number): Promise<void> {
    await tx.execute(`DELETE FROM group_message_one_shot_keys WHERE stored_ms < ?`, [cutoffMs]);
    await tx.execute(`DELETE FROM group_key_want_numbers WHERE asked_ms < ?`, [cutoffMs]);
  }

  /** Whether a want of this chain was sent (a row stands) — the only answer a device takes. */
  async wantSent(tx: Tx, chain: KeyChainRef): Promise<boolean> {
    const row = await tx.get<{ one: number }>(
      `SELECT 1 AS one FROM group_key_wants
        WHERE ${WANT_CHAIN}`,
      chainArgs(chain),
    );
    return row !== null;
  }

  /**
   * The numbers of `numbers` a want of this device named (a row stands): this device's proof
   * that it asked for them, the only keys it takes.
   */
  async askedNumbers(tx: Tx, chain: KeyChainRef, numbers: number[]): Promise<Set<number>> {
    if (numbers.length === 0) return new Set();
    const rows = await tx.getAll<{ message_number: number }>(
      `SELECT message_number FROM group_key_want_numbers
        WHERE ${WANT_CHAIN} AND message_number IN (SELECT value FROM json_each(?))`,
      [...chainArgs(chain), JSON.stringify(numbers)],
    );
    return new Set(rows.map(r => r.message_number));
  }

  /**
   * The author answered these numbers (with a key or without). Only rows a want of this device
   * wrote are marked: an answer never creates the record of an ask.
   */
  async markNumbersAnswered(
    tx: Tx,
    chain: KeyChainRef,
    numbers: number[],
    nowMs: number,
  ): Promise<void> {
    if (numbers.length === 0) return;
    await tx.execute(
      `UPDATE group_key_want_numbers SET answered_ms = ?
        WHERE ${WANT_CHAIN} AND message_number IN (SELECT value FROM json_each(?))`,
      [nowMs, ...chainArgs(chain), JSON.stringify(numbers)],
    );
  }

  /** Whether the author answered this number of the chain (a number no want named is not). */
  async numberAnswered(tx: Tx, chain: KeyChainRef, messageNumber: number): Promise<boolean> {
    const row = await tx.get<{ answered_ms: number | null }>(
      `SELECT answered_ms FROM group_key_want_numbers WHERE ${WANT_CHAIN} AND message_number = ?`,
      [...chainArgs(chain), messageNumber],
    );
    return row !== null && row.answered_ms !== null;
  }
}
