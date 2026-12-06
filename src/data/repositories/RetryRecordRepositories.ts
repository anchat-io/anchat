/**
 * What a device remembers so it can answer a retry (migration 0117): who a version was meant for, and — for a group message it
 * authored — the chain key that opens it.
 *
 * Both are written in the transaction that writes the message row (a send, an
 * edit, an open), after the row: they reference it, and go with it.
 */

import type { Tx } from "@/infrastructure/db";

interface DbHandle {
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
  get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
}

/** One device a version was meant for; `sessionId` where this device sealed to it. */
export interface AddressedDevice {
  deviceId: string;
  sessionId: string | null;
}

export class MessageAddressedDeviceRepository {
  constructor(private readonly db: DbHandle) {}

  /**
   * Record the devices a version was meant for. Adds, never replaces: an open
   * on a sibling knows the list and not the sessions, the sending device knows
   * both, and a session once recorded is kept. Only for a row that was stored:
   * a writer that refused it (an erased conversation, a purged sender) leaves
   * nothing to record, and the record never outlives what it describes.
   */
  async record(
    messageId: string,
    versionId: string,
    devices: readonly AddressedDevice[],
    tx: Tx,
  ): Promise<void> {
    for (const d of devices) {
      await tx.execute(
        `INSERT INTO message_addressed_devices (message_id, version_id, device_id, session_id)
         SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM messages WHERE message_id = ?)
         ON CONFLICT(message_id, version_id, device_id) DO UPDATE SET
           session_id = COALESCE(message_addressed_devices.session_id, excluded.session_id)`,
        [messageId, versionId, d.deviceId, d.sessionId, messageId],
      );
    }
  }

  /**
   * The devices a version was meant for, as this device knows them. Inside a
   * transaction, pass its `tx` (an answer judged in a deposit's transaction).
   */
  async forVersion(messageId: string, versionId: string, tx?: Tx): Promise<AddressedDevice[]> {
    const rows = await (tx ?? this.db).getAll<{ device_id: string; session_id: string | null }>(
      `SELECT device_id, session_id FROM message_addressed_devices
        WHERE message_id = ? AND version_id = ? ORDER BY device_id`,
      [messageId, versionId],
    );
    return rows.map(r => ({ deviceId: r.device_id, sessionId: r.session_id }));
  }
}

export interface GroupMessageKeyRow {
  message_id: string;
  version_id: string;
  conversation_id: string;
  epoch: number;
  message_number: number;
  /** The chain message key, sealed under this device's wrap key. */
  sealed_key: string;
  /** The chain's signing key (base64): the answer carries it, the member checks it. */
  signing_public: string;
  /** The group state the chain was minted for (base64). */
  group_state_hash: string;
  created_at: string;
  /** A private group's log head the message was sealed at; null for none recorded. */
  log_rev: number | null;
  log_hash: string | null;
}

/** How long an authored message's key is kept: the life of a body. */
export const GROUP_MESSAGE_KEY_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export class GroupMessageKeyRepository {
  constructor(private readonly db: DbHandle) {}

  async save(row: GroupMessageKeyRow, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT INTO group_message_keys
         (message_id, version_id, conversation_id, epoch, message_number, sealed_key,
          signing_public, group_state_hash, created_at, log_rev, log_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(message_id, version_id, epoch) DO NOTHING`,
      [
        row.message_id,
        row.version_id,
        row.conversation_id,
        row.epoch,
        row.message_number,
        row.sealed_key,
        row.signing_public,
        row.group_state_hash,
        row.created_at,
        row.log_rev,
        row.log_hash,
      ],
    );
  }

  /**
   * The key a message was sealed under at ONE epoch. A re-addressed copy is sealed again under
   * the current epoch, so a (message, version) can have several: the epoch is the one the
   * requester's payload names, never "the" key of the message.
   */
  async find(
    messageId: string,
    versionId: string,
    epoch: number,
  ): Promise<GroupMessageKeyRow | null> {
    return this.db.get<GroupMessageKeyRow>(
      `SELECT message_id, version_id, conversation_id, epoch, message_number, sealed_key,
              signing_public, group_state_hash, created_at, log_rev, log_hash
         FROM group_message_keys WHERE message_id = ? AND version_id = ? AND epoch = ?`,
      [messageId, versionId, epoch],
    );
  }

  /**
   * The key of this device's own message at one chain position (local 0298): a key
   * want names the NUMBERS that wait, since a held deposit's ids are sealed. Read in `tx`.
   */
  async atPosition(
    conversationId: string,
    epoch: number,
    messageNumber: number,
    tx: Tx,
  ): Promise<GroupMessageKeyRow | null> {
    return tx.get<GroupMessageKeyRow>(
      `SELECT message_id, version_id, conversation_id, epoch, message_number, sealed_key,
              signing_public, group_state_hash, created_at, log_rev, log_hash
         FROM group_message_keys WHERE conversation_id = ? AND epoch = ? AND message_number = ?
        LIMIT 1`,
      [conversationId, epoch, messageNumber],
    );
  }

  /** Keys older than a body lives: nothing they open can still be asked for. */
  async pruneBefore(cutoffIso: string, tx: Tx): Promise<number> {
    const result = await tx.execute(`DELETE FROM group_message_keys WHERE created_at < ?`, [
      cutoffIso,
    ]);
    return result.rowsAffected;
  }
}
