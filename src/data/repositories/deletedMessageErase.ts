/**
 * A deleted message keeps nothing on the device but its tombstone.
 *
 * A delete used to set `deleted_at` and nothing else: the body sealed under the
 * wrap key stayed in the row, the attachment rows kept their sealed file keys,
 * and the media files stayed on disk. Anyone who reaches the wrap key (an AFU
 * extraction that also reads the Keychain) read every message the user had
 * deleted; so could the running app.
 *
 * ONE RULE, for every writer that leaves a message deleted — a delete confirmed
 * (`deleteFromSync`: the own delete's settle, a delete for everyone from another
 * member or device, a Clear chat's rows) and a snapshot or history page that
 * carries the message already deleted (`upsertFromSync`) — run in that writer's
 * own transaction:
 *
 *  - the row keeps what the app needs of a deleted message: its id, conversation,
 *    sender, kind, times, positions (`created_seq`, `server_seq`: the held ranges
 *    and the version compare) and `deleted_at`. Its body (`encrypted_content`, set
 *    to ''), the version an unsettled edit kept beside it (`held_*`), its metadata
 *    (mentions, the reply and forward links, link previews) and its hash go;
 *  - its attachment rows (with the sealed file keys) are deleted, each one first
 *    copied into `file_erase_owed` (migration 0093, the purge's own debt), so the
 *    erase drain deletes the files those rows named — the cache copy, the sender's
 *    own, the thumbnails — after the commit, and retries a delete that failed;
 *  - what hung off it goes: reactions, its open state (a wait for a key nobody
 *    needs now), a newer version waiting for its body, the per-version message
 *    keys and the devices it was addressed to;
 *  - the outbox keeps no body of it: every SETTLED send, edit,
 *    re-address or resend of it loses the own copy, the ciphertext and the plan's
 *    sealed event (`eraseSettledBodiesOfMessage`); one still on its way settles
 *    moot (its planner finds the message deleted) and loses its body at that
 *    settle (`OutboxRepository.markSynced`);
 *  - the WAL is owed a checkpoint (`ERASURE_CHECKPOINT_OWED`, LocalDb): with
 *    `secure_delete` the pages written are zeroed, their earlier images in the
 *    WAL are not until a checkpoint copies over them.
 *
 * NOT at the tap. A delete this device makes is written first (`deleteLocal`) and
 * may be REFUSED, and a refused delete puts the message back (`restoreLocal`): its
 * body must still be there. The erase runs when the delete is confirmed — the
 * settle of `dm.delete` / `grp.delete`, the server's `message.deleted` for a
 * public group — which every own delete reaches through `deleteFromSync`. Until
 * then the row is hidden (deleted_at) with its body kept.
 *
 * Receipts stay: a read cursor and the unread counts are computed over them.
 *
 * The tombstone's body is '' and nothing else writes ''. A body is never empty on
 * this device otherwise: an own message is sealed for itself (`anc2:`), a
 * received one is stored as its ciphertext. So a deleted row with '' is an erased
 * one, which `restoreLocal` never brings back.
 */

import type { Tx } from "@/infrastructure/db";
import { CONVERSATION_WIPE_ARMED } from "./conversationWipes";
import { ERASURE_CHECKPOINT_OWED } from "@/infrastructure/db/erasureCheckpoint";
import { activeMediaAccount } from "@/shared/mediaPaths";
import { eraseSettledBodiesOfMessage } from "./OutboxRepository";

/** A deleted message whose attachments must be owed to the erase drain, with no account bound. */
export class DeletedMessageEraseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeletedMessageEraseError";
  }
}

/** Tables keyed by a message that a deleted message keeps nothing in. One statement each. */
const HANGING_OFF = [
  `DELETE FROM message_reactions WHERE message_id = ?`,
  `DELETE FROM message_open_state WHERE message_id = ?`,
  `DELETE FROM message_pending_versions WHERE message_id = ?`,
  `DELETE FROM group_message_keys WHERE message_id = ?`,
  `DELETE FROM message_addressed_devices WHERE message_id = ?`,
] as const;

/**
 * Erase what a deleted message still holds, in the caller's transaction. Only a
 * row that IS deleted (`deleted_at` set) is touched; a row that is not, or is
 * not here, is left alone. Returns whether anything was erased.
 */
export async function eraseDeletedMessage(tx: Tx, messageId: string): Promise<boolean> {
  const row = await tx.get<{ erased: number; files: number }>(
    `SELECT (encrypted_content = '' AND held_content IS NULL AND metadata IS NULL) AS erased,
            (SELECT COUNT(*) FROM message_attachments WHERE message_id = m.message_id) AS files
       FROM messages m
      WHERE message_id = ? AND deleted_at IS NOT NULL`,
    [messageId],
  );
  if (!row) return false;
  if (row.files > 0) {
    const accountId = activeMediaAccount();
    if (accountId === null) {
      // The files are named by the account they were written for; with none
      // bound the debt cannot be recorded, and the rows that name them are
      // all that does. Refused whole: the delete is applied again later.
      throw new DeletedMessageEraseError(
        "a deleted message's attachments cannot be owed: no media account is bound",
      );
    }
    await tx.execute(
      `INSERT INTO file_erase_owed (account_id, row_json, armed_at)
       SELECT ?, json_object(
                'message_id', message_id, 'attachment_type', attachment_type,
                'file_name', file_name, 'encrypted_file_url', encrypted_file_url,
                'mime_type', mime_type, 'thumbnail_url', thumbnail_url,
                'file_hash', file_hash, 'client_local_path', client_local_path),
              ?
         FROM message_attachments WHERE message_id = ?`,
      [accountId, new Date().toISOString(), messageId],
    );
    await tx.execute(`DELETE FROM message_attachments WHERE message_id = ?`, [messageId]);
    // The drain deletes the files now (after this commit), and again at launch
    // for one that could not be deleted.
    tx.emit(CONVERSATION_WIPE_ARMED);
  }
  for (const sql of HANGING_OFF) await tx.execute(sql, [messageId]);
  const outboxErased = await eraseSettledBodiesOfMessage(tx, messageId);
  if (!row.erased) {
    await tx.execute(
      `UPDATE messages
          SET encrypted_content = '',
              content_hash = NULL,
              metadata = NULL,
              reply_to_message_id = NULL,
              forwarded_from_message_id = NULL,
              held_content = NULL,
              held_version_id = NULL,
              held_edited_at = NULL,
              held_is_edited = NULL,
              edit_state = NULL,
              edit_failed_reason = NULL
        WHERE message_id = ? AND deleted_at IS NOT NULL`,
      [messageId],
    );
  }
  // What was written over is still in the WAL's earlier frames; a row
  // erased before has nothing new there.
  if (row.files > 0 || !row.erased || outboxErased > 0) tx.emit(ERASURE_CHECKPOINT_OWED);
  return true;
}
