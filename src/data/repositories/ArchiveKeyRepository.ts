/**
 * Local store for a public group's archive keys (migrations 0051), and for the
 * links between them this device knows stand on the server (migration 0344).
 *
 * `sealed_key` is opaque here, exactly as in `SenderKeyRepository` and
 * `RatchetSessionRepository`: this class moves rows, it never opens them.
 * Sealing lives where the wrap key is, so one place in the codebase turns a row
 * into key material.
 *
 * NOTHING IS EVER DELETED, AND THAT IS THE OPPOSITE OF THE TABLE NEXT DOOR
 *
 * `SenderKeyRepository` retires our own epochs on rotation, because discarding
 * them IS the forward secrecy. Here, keeping every key IS the archive: a member
 * scrolling back a year needs the key from a year ago, and so does the member
 * who joins tomorrow. The one delete on this class, `discardUnsent`, is not of
 * that history: it takes back a key that was minted for a message the server
 * refused, that no message of the group was ever sent under and that left this
 * device in no envelope. Nothing a member could read depends on it.
 *
 * TWO TABLES BECAUSE THERE ARE TWO QUESTIONS
 *
 * "Which keys do I hold" is about reading, and the answer is a set that only
 * grows. "Which key should I write under" is about sending, and the answer is
 * one key bound to the membership state this device has verified. Keeping the
 * second on the shared key table would mean a flag every holder had to agree
 * on; keeping it separate makes it what it is — this device's current binding.
 */

import { isConversationClosed } from "./conversationWipes";

import type { Tx } from "@/infrastructure/db";

export interface ArchiveKeyRow {
  conversation_id: string;
  key_id: string;
  sealed_key: string;
  created_at: string;
  /**
   * The membership head this key was minted for (migration 0053), or null for a
   * key whose era this device does not know.
   *
   * Readable either way. WRITABLE only while the chain since this state has
   * only added members (`writableArchiveEras`) — a key from before a removal
   * still opens its own messages, and must never be used to write new ones,
   * because the removed member holds it too.
   */
  group_state_hash: string | null;
}

interface ArchiveKeyBindingRow {
  conversation_id: string;
  key_id: string;
  group_state_hash: string;
  updated_at: string;
}

interface DbHandle {
  execute: (sql: string, args?: readonly unknown[]) => Promise<{ rowsAffected: number }>;
  get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

export class ArchiveKeyRepository {
  constructor(private readonly db: DbHandle) {}

  /** One key by the id a message names. */
  async find(conversationId: string, keyId: string, tx?: Tx): Promise<ArchiveKeyRow | null> {
    const runner = tx ?? this.db;
    return runner.get<ArchiveKeyRow>(
      `SELECT conversation_id, key_id, sealed_key, created_at, group_state_hash
         FROM archive_keys WHERE conversation_id = ? AND key_id = ?`,
      [conversationId, keyId],
    );
  }

  /** Every key this device holds for a group — what it can answer wants with. */
  async listForConversation(conversationId: string, tx?: Tx): Promise<ArchiveKeyRow[]> {
    const runner = tx ?? this.db;
    return runner.getAll<ArchiveKeyRow>(
      `SELECT conversation_id, key_id, sealed_key, created_at, group_state_hash
         FROM archive_keys WHERE conversation_id = ? ORDER BY created_at`,
      [conversationId],
    );
  }

  /**
   * Every key this device holds, in every conversation: what a device approved
   * into the account is owed, one hand-over row per key (`queueDeviceAdmissionHandOver`). Read in the approval's transaction. A
   * conversation erased here holds none (`wipeConversation` deletes its keys).
   */
  async listHeld(tx: Tx): Promise<{ conversation_id: string; key_id: string }[]> {
    return tx.getAll<{ conversation_id: string; key_id: string }>(
      `SELECT conversation_id, key_id FROM archive_keys ORDER BY conversation_id, created_at`,
    );
  }

  /**
   * Store a key.
   *
   * IGNORE rather than REPLACE on conflict. The primary key is a hash of the
   * key material, so a row already filed under this id holds these exact bytes
   * — there is nothing to update, and an overwrite could only ever replace a
   * good key with a bad one if a caller ever passed an unverified pair.
   */
  async save(row: ArchiveKeyRow, tx?: Tx): Promise<void> {
    const runner = tx ?? this.db;
    // Tombstone: no key is kept for a conversation erased here.
    if (await isConversationClosed(runner, row.conversation_id)) return;
    await runner.execute(
      `INSERT INTO archive_keys
         (conversation_id, key_id, sealed_key, created_at, group_state_hash)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(conversation_id, key_id) DO UPDATE SET
         -- The KEY never changes (the id is its hash), so only the era can, and
         -- only from unknown to known: a share that arrives carrying its head
         -- teaches a row we already had. Learning it late is how a key becomes
         -- adoptable; forgetting it would silently cost a mint forever. A KNOWN
         -- era is never replaced: a later share relabelling a key we hold with
         -- a newer state would make it writable past a removal.
         group_state_hash = COALESCE(archive_keys.group_state_hash, excluded.group_state_hash)`,
      [row.conversation_id, row.key_id, row.sealed_key, row.created_at, row.group_state_hash],
    );
  }

  /** Which key this device writes under, and the membership head it is for. */
  async findBinding(conversationId: string, tx?: Tx): Promise<ArchiveKeyBindingRow | null> {
    const runner = tx ?? this.db;
    return runner.get<ArchiveKeyBindingRow>(
      `SELECT conversation_id, key_id, group_state_hash, updated_at
         FROM archive_key_binding WHERE conversation_id = ?`,
      [conversationId],
    );
  }

  /** Bind this device's sends to a key, for a membership state it verified. */
  async saveBinding(row: ArchiveKeyBindingRow, tx?: Tx): Promise<void> {
    const runner = tx ?? this.db;
    // Tombstone: nothing is stored for a conversation erased here.
    if (await isConversationClosed(runner, row.conversation_id)) return;
    await runner.execute(
      `INSERT INTO archive_key_binding (conversation_id, key_id, group_state_hash, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(conversation_id) DO UPDATE SET
         key_id = excluded.key_id,
         group_state_hash = excluded.group_state_hash,
         updated_at = excluded.updated_at`,
      [row.conversation_id, row.key_id, row.group_state_hash, row.updated_at],
    );
  }

  /**
   * Take back a key this device minted for a message that was REFUSED, with the
   * binding that points at it.
   *
   * A send that mints a key binds this device's writes to it in the transaction
   * of the seal, and queues the key's hand-over as children of the message. When
   * the message is answered no for good the children are closed
   * (PARENT_FAILED) and the key goes to nobody — and a key left bound would be
   * ADOPTED by the next send as "the group's current key", with no hand-over
   * (`mintReason: "adopted"`), writing a message only this device can open: the
   * defect the hand-over exists to remove, back through the refusal. Taken back,
   * the next send finds nothing bound and mints, with a hand-over of its own.
   *
   * The caller's contract, which this cannot check: the key sealed nothing that
   * was sent. The flusher holds a later message of the conversation back while
   * the hand-over of an unsettled message is queued (`AWAITS_MINTED_KEY`), so
   * the refused message is the only one that was ever sealed under it.
   *
   * Idempotent: a crash between this and the closing of the hand-over rows
   * repeats it. Returns whether a key row was removed.
   */
  async discardUnsent(conversationId: string, keyId: string, tx: Tx): Promise<boolean> {
    await tx.execute(`DELETE FROM archive_key_binding WHERE conversation_id = ? AND key_id = ?`, [
      conversationId,
      keyId,
    ]);
    const removed = await tx.execute(
      `DELETE FROM archive_keys WHERE conversation_id = ? AND key_id = ?`,
      [conversationId, keyId],
    );
    return removed.rowsAffected > 0;
  }

  /**
   * The links of a conversation this device knows stand on the server (migration
   * 0344): `key_id` the newer key a link is sealed under, `prev_key_id` the older
   * key inside. What a pass reads so it asks the network only about the others.
   */
  async listLinkedPairs(
    conversationId: string,
    tx?: Tx,
  ): Promise<{ key_id: string; prev_key_id: string }[]> {
    const runner = tx ?? this.db;
    return runner.getAll<{ key_id: string; prev_key_id: string }>(
      `SELECT key_id, prev_key_id FROM archive_key_links_out
        WHERE conversation_id = ? ORDER BY key_id, prev_key_id`,
      [conversationId],
    );
  }

  /**
   * Record links this device read and verified, or wrote and had accepted. In the
   * caller's transaction: with the keys a walk stored through them, or alone after
   * a write. A pair already known stays as it is.
   */
  async recordLinkedPairs(
    conversationId: string,
    pairs: ReadonlyArray<{ key_id: string; prev_key_id: string }>,
    tx: Tx,
  ): Promise<void> {
    if (pairs.length === 0) return;
    // Nothing is kept for a conversation erased here, as for its keys.
    if (await isConversationClosed(tx, conversationId)) return;
    for (const pair of pairs) {
      await tx.execute(
        `INSERT OR IGNORE INTO archive_key_links_out (conversation_id, key_id, prev_key_id)
         VALUES (?, ?, ?)`,
        [conversationId, pair.key_id, pair.prev_key_id],
      );
    }
  }

  /** Forget what was known of a conversation's links: its keys are going too. */
  async forgetLinkedPairs(conversationId: string, tx: Tx): Promise<void> {
    await tx.execute(`DELETE FROM archive_key_links_out WHERE conversation_id = ?`, [
      conversationId,
    ]);
  }

  /**
   * The ids this device is missing out of a set a conversation's rows name.
   *
   * Asked as one query rather than one per message: a window of fifty rows may
   * name three keys, and finding out which of the three are absent should not
   * cost fifty round trips on the connection the chat is waiting for.
   */
  async missingKeyIds(
    conversationId: string,
    keyIds: readonly string[],
    tx?: Tx,
  ): Promise<string[]> {
    if (keyIds.length === 0) return [];
    const runner = tx ?? this.db;
    const placeholders = keyIds.map(() => "?").join(",");
    const held = await runner.getAll<{ key_id: string }>(
      `SELECT key_id FROM archive_keys
        WHERE conversation_id = ? AND key_id IN (${placeholders})`,
      [conversationId, ...keyIds],
    );
    const have = new Set(held.map(r => r.key_id));
    return keyIds.filter(id => !have.has(id));
  }
}
