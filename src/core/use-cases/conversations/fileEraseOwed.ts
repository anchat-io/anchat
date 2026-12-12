/**
 * Files a purge still owes the disk (migration 0093).
 *
 * A purge deletes rows in its own transaction — a vanished member's messages in
 * a group, where nothing erases the conversation — and those rows were the only
 * thing that named the files decrypted from them. So the purge keeps a copy of
 * each attachment row it deletes (`file_erase_owed`), and this drain names the
 * files from it, through the writers' own path functions as the conversation
 * erase does, and deletes them — leaving any file a row still here names (a
 * forward kept in another conversation).
 */

import type { Tx } from "@/infrastructure/db";
import type { WipeAttachmentRow, WipeDeps } from "./wipeConversation";

interface FileEraseResult {
  /** Owed rows whose files are gone (or were someone else's). */
  erased: number;
  /** Owed rows a delete failed for: kept, for the next drain. */
  pending: number;
}

/**
 * Delete what the owed rows name — for the account whose files are being
 * written now (a drain that outlived its account names nothing, as the
 * conversation erase). A row is spent only once every file it names is gone;
 * deletes are idempotent, so a row retried whole costs nothing twice.
 */
export async function drainOwedFileErases(
  deps: Pick<WipeDeps, "db" | "filesOf" | "mediaAccount" | "removeFile" | "forgetCacheKeys">,
): Promise<FileEraseResult> {
  const result: FileEraseResult = { erased: 0, pending: 0 };
  const accountId = deps.mediaAccount();
  if (!accountId) return result;
  const owed = await deps.db.getAllFresh<{ id: number; row_json: string }>(
    `SELECT id, row_json FROM file_erase_owed WHERE account_id = ? ORDER BY id`,
    [accountId],
  );
  if (owed.length === 0) return result;

  // Every name the rows still here produce: those files are someone else's.
  const stillNamed = new Set<string>();
  const rows = await deps.db.getAllFresh<WipeAttachmentRow>(
    `SELECT attachment_id, message_id, attachment_type, file_name, encrypted_file_url,
            mime_type, thumbnail_url, file_hash, client_local_path
       FROM message_attachments`,
  );
  for (const row of rows) {
    const files = deps.filesOf(row, accountId);
    for (const part of [files.blob, files.message]) {
      part.paths.forEach(p => stillNamed.add(p));
      part.cacheKeys.forEach(k => stillNamed.add(k));
    }
  }

  const spent: number[] = [];
  for (const item of owed) {
    const files = deps.filesOf(JSON.parse(item.row_json) as WipeAttachmentRow, accountId);
    const mine = (name: string) => !stillNamed.has(name);
    try {
      for (const part of [files.blob, files.message]) {
        for (const path of part.paths.filter(mine)) await deps.removeFile(path);
      }
      const keys = [...files.blob.cacheKeys, ...files.message.cacheKeys].filter(mine);
      if (keys.length > 0) await deps.forgetCacheKeys(keys, accountId);
      spent.push(item.id);
      result.erased += 1;
    } catch {
      result.pending += 1;
    }
  }
  if (spent.length > 0) {
    await deps.db.runInTransaction(async tx => {
      for (const id of spent) {
        await tx.execute(`DELETE FROM file_erase_owed WHERE id = ?`, [id]);
      }
    });
  }
  return result;
}

interface AvatarEraseDeps extends Pick<WipeDeps, "db" | "mediaAccount"> {
  /** Every entry in the account's cache index: its key and the file it names. */
  cacheEntries(accountId: string): Promise<Array<{ key: string; uri: string }>>;
  /**
   * Forget these entries and delete their files — each only while its key
   * still names the file listed (a key rewritten since is another file).
   */
  forgetEntries(
    entries: ReadonlyArray<{ key: string; uri: string }>,
    accountId: string,
  ): Promise<void>;
  /** The account's avatars directory (mediaPaths.avatarsDirFor). */
  avatarsDir(accountId: string): string;
}

/**
 * Forget the avatars a purge or an erase owes (migration 0094): every cache key
 * under the owed prefix, and the exact keys of the public ones — each only if
 * its file is in this account's avatars directory. Forgetting an entry deletes
 * its file. A row is spent once that has run; a throw keeps it.
 */
export async function drainOwedAvatarErases(deps: AvatarEraseDeps): Promise<FileEraseResult> {
  const result: FileEraseResult = { erased: 0, pending: 0 };
  const accountId = deps.mediaAccount();
  if (!accountId) return result;
  const owed = await deps.db.getAllFresh<{ id: number; key_prefix: string; exact_keys: string }>(
    `SELECT id, key_prefix, exact_keys FROM avatar_erase_owed WHERE account_id = ? ORDER BY id`,
    [accountId],
  );
  if (owed.length === 0) return result;

  // ONLY an avatar's own entry. The index is one keyspace — attachments by
  // CID, voice memos, link previews — and the exact keys are values a contact
  // or a group's creator chose: set to another conversation's CID, they would
  // name its decrypted file. An entry is a candidate here only when its file is
  // in this account's avatars directory. Listed once per
  // drain: a boot re-purge owes a row per purged user.
  const avatarsDir = deps.avatarsDir(accountId);
  let candidates: Array<{ key: string; uri: string }>;
  try {
    candidates = (await deps.cacheEntries(accountId)).filter(e => e.uri.startsWith(avatarsDir));
  } catch {
    return { erased: 0, pending: owed.length };
  }

  const spent: number[] = [];
  for (const item of owed) {
    try {
      // A public avatar's URL or CID can be another contact's or group's too
      // (the same picture): kept while any row here still shows it.
      const exact = new Set<string>();
      for (const key of JSON.parse(item.exact_keys) as string[]) {
        if (!(await stillShown(deps.db, key))) exact.add(key);
      }
      const entries = candidates.filter(e => e.key.startsWith(item.key_prefix) || exact.has(e.key));
      if (entries.length > 0) await deps.forgetEntries(entries, accountId);
      spent.push(item.id);
      result.erased += 1;
    } catch {
      result.pending += 1;
    }
  }
  if (spent.length > 0) {
    await deps.db.runInTransaction(async tx => {
      for (const id of spent) {
        await tx.execute(`DELETE FROM avatar_erase_owed WHERE id = ?`, [id]);
      }
    });
  }
  return result;
}

/** Whether a contact or a conversation on this device still shows this avatar. */
async function stillShown(db: WipeDeps["db"], key: string): Promise<boolean> {
  const [row] = await db.getAllFresh<{ n: number }>(
    `SELECT (SELECT COUNT(*) FROM users WHERE profile_picture_url = ?)
          + (SELECT COUNT(*) FROM conversations WHERE avatar_url = ? OR public_avatar_cid = ?) AS n`,
    [key, key, key],
  );
  if (!row) throw new Error("avatar use count read nothing"); // an aggregate always answers
  return row.n > 0;
}

/**
 * Owe a vanished contact's avatars (migration 0094): every one cached under
 * their id, and the public one under its URL — read from their row, so this
 * runs before the purge deletes it. A debt still waiting is not owed twice; one drained is owed
 * again by a later purge (one listing of the index). Whether their row was
 * still here (a first purge, worth draining now).
 */
export async function oweUserAvatars(
  tx: Tx,
  accountId: string,
  userId: string,
  at: string,
): Promise<boolean> {
  // The prefix is owed even when their row is already gone: the screen may have
  // cached their avatar from a URL it learned elsewhere. The public
  // one only while the row still says what it was.
  const row = await tx.get<{ profile_picture_url: string | null }>(
    `SELECT profile_picture_url FROM users WHERE user_id = ?`,
    [userId],
  );
  const exact = row?.profile_picture_url ? [row.profile_picture_url] : [];
  // Owed once: the same debt still waiting (the prefix and the exact keys alike) is not owed
  // again, so a replay that changes nothing writes nothing (`purgeUserLocally` tells the lists only
  // of a purge that wrote a row).
  // MUTATION: owed again on every replay — the purge of a swept user reads as a change each time.
  const prefix = `user_avatar_${userId}_`;
  const exactKeys = JSON.stringify(exact);
  await tx.execute(
    `INSERT INTO avatar_erase_owed (account_id, key_prefix, exact_keys, armed_at)
     SELECT ?, ?, ?, ?
      WHERE NOT EXISTS (
        SELECT 1 FROM avatar_erase_owed
         WHERE account_id = ? AND key_prefix = ? AND exact_keys = ?)`,
    [accountId, prefix, exactKeys, at, accountId, prefix, exactKeys],
  );
  // Worth a drain now only on the purge that found them here: the boot replay
  // of every purge leaves its rows to the launch drain, not one pass each.
  return row !== null;
}

/**
 * Owe a conversation's picture on its full erase (migration 0094): every avatar
 * cached under its id, and the public one under its URL or CID — read before
 * the erase clears those columns.
 */
export async function oweConversationAvatars(
  tx: Tx,
  accountId: string,
  conversationId: string,
  at: string,
): Promise<void> {
  await tx.execute(
    `INSERT INTO avatar_erase_owed (account_id, key_prefix, exact_keys, armed_at)
     SELECT ?, 'avatar_' || conversation_id || '_',
            CASE WHEN avatar_url IS NULL AND public_avatar_cid IS NULL THEN '[]'
                 WHEN public_avatar_cid IS NULL THEN json_array(avatar_url)
                 WHEN avatar_url IS NULL THEN json_array(public_avatar_cid)
                 ELSE json_array(avatar_url, public_avatar_cid) END, ?
       FROM conversations WHERE conversation_id = ?`,
    [accountId, at, conversationId],
  );
}
