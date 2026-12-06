/**
 * ConversationFolderRepository — manual folders for the chat list.
 *
 * Two tables, one repository, because they are never useful apart: a folder
 * with no way to read its members is a name, and an assignment with no folder
 * to point at is orphaned state.
 *
 * Per-user private state keyed on the user. PROJECTIONS of the account's `folder` and
 * `folder-item` records, laid by `recordProjections.ts`, the only
 * writer, in the record's own transaction: the server holds sealed records it cannot
 * read. How someone files their own chats is nobody else's business, and the people in
 * a conversation must not learn it has been filed under "Work".
 *
 * ONE CONVERSATION, ONE FOLDER is enforced by the primary key on
 * (conversation_id, user_id): moving is an upsert that replaces the row, and
 * there is no insert that could leave a conversation in two folders. Nothing
 * here has to remember the rule.
 *
 * Removing a folder's projection removes its items in the same transaction. The
 * schema has no cascade on purpose — foreign keys are not enforced here, so a cascade
 * would read like a guarantee while doing nothing.
 */

import type { Tx } from "@/infrastructure/db";

export interface ConversationFolderRow {
  folder_id: string;
  user_id: string;
  name: string;
  sort_order: number;
  updated_at: string;
  server_seq?: number | null;
}

export interface ConversationFolderItemRow {
  conversation_id: string;
  user_id: string;
  folder_id: string;
  /** Pinned INSIDE this folder. Independent of conversation_pins, which is All. */
  folder_pinned: number;
  updated_at: string;
  server_seq?: number | null;
}

// The strip's order, left to right. One statement for every read of it, so the
// order a reorder decides from is the order the user is looking at.
const LIST_FOLDERS = `SELECT * FROM conversation_folders WHERE user_id = ? ORDER BY sort_order ASC, name ASC`;

const UPSERT_FOLDER = `INSERT INTO conversation_folders
    (folder_id, user_id, name, sort_order, updated_at, server_seq)
   VALUES (?, ?, ?, ?, ?, ?)
   ON CONFLICT(folder_id) DO UPDATE SET
     name = excluded.name,
     sort_order = excluded.sort_order,
     updated_at = excluded.updated_at,
     server_seq = COALESCE(excluded.server_seq, conversation_folders.server_seq)`;

const UPSERT_ITEM = `INSERT INTO conversation_folder_items
    (conversation_id, user_id, folder_id, folder_pinned, updated_at, server_seq)
   VALUES (?, ?, ?, ?, ?, ?)
   ON CONFLICT(conversation_id, user_id) DO UPDATE SET
     folder_id = excluded.folder_id,
     folder_pinned = excluded.folder_pinned,
     updated_at = excluded.updated_at,
     server_seq = COALESCE(excluded.server_seq, conversation_folder_items.server_seq)`;

/**
 * The projection writers (`projectFolder` … `unprojectItem`) announce nothing: their one
 * caller, recordProjections.ts, announces `conversation_folders_changed:<user>` ONCE per
 * transaction, so a reorder of many folders reloads the strip once.
 *
 * No database handle of its own: every read and write here runs on a
 * transaction the caller opened, so there is no path back to the read
 * connection and its stale answers.
 */
export class ConversationFolderRepository {
  /**
   * The chips, left to right, read inside a transaction.
   *
   * Every read of folder state goes through a transaction: the chat
   * screen's reload, so it sees only committed rows and folders and items from
   * the same state; and a use case that decides what to write from what is
   * there (reorder), so a sync apply cannot slip between the read
   * and the writes built from it.
   */
  async listFoldersInTx(userId: string, tx: Tx): Promise<ConversationFolderRow[]> {
    return tx.getAll<ConversationFolderRow>(LIST_FOLDERS, [userId]);
  }

  /** Every assignment this user has, for building conversation → folder. */
  async listItemsInTx(userId: string, tx: Tx): Promise<ConversationFolderItemRow[]> {
    return tx.getAll<ConversationFolderItemRow>(
      `SELECT * FROM conversation_folder_items WHERE user_id = ?`,
      [userId],
    );
  }

  /** The highest sort_order in use, so a new folder lands at the end. -1 when none. */
  async maxSortOrderInTx(userId: string, tx: Tx): Promise<number> {
    const row = await tx.get<{ max_order: number | null }>(
      `SELECT MAX(sort_order) AS max_order FROM conversation_folders WHERE user_id = ?`,
      [userId],
    );
    return row?.max_order ?? -1;
  }

  /** The projection of a `folder` record. */
  async projectFolder(row: ConversationFolderRow, tx: Tx): Promise<void> {
    await tx.execute(UPSERT_FOLDER, [
      row.folder_id,
      row.user_id,
      row.name,
      row.sort_order,
      row.updated_at,
      row.server_seq ?? null,
    ]);
  }

  /**
   * A deleted `folder` record: the folder AND its filings, both, always, in one transaction —
   * leaving items behind would file conversations under a folder that no longer exists:
   * still shown in All, which ignores folders, but in no folder view.
   */
  async unprojectFolder(folderId: string, userId: string, tx: Tx): Promise<void> {
    await tx.execute(`DELETE FROM conversation_folder_items WHERE folder_id = ? AND user_id = ?`, [
      folderId,
      userId,
    ]);
    await tx.execute(`DELETE FROM conversation_folders WHERE folder_id = ? AND user_id = ?`, [
      folderId,
      userId,
    ]);
  }

  /** The projection of a `folder-item` record whose folder is held. */
  async projectItem(row: ConversationFolderItemRow, tx: Tx): Promise<void> {
    await tx.execute(UPSERT_ITEM, [
      row.conversation_id,
      row.user_id,
      row.folder_id,
      row.folder_pinned ? 1 : 0,
      row.updated_at,
      row.server_seq ?? null,
    ]);
  }

  /** A filing out of every folder, deleted, or whose folder is not held. */
  async unprojectItem(conversationId: string, userId: string, tx: Tx): Promise<void> {
    await tx.execute(
      `DELETE FROM conversation_folder_items WHERE conversation_id = ? AND user_id = ?`,
      [conversationId, userId],
    );
  }
}
