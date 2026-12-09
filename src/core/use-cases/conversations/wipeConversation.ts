/**
 * Erase a conversation from this device.
 *
 * Carries out every wipe armed in `conversation_wipes` (armed only by a fact the
 * server wrote — see data/repositories/conversationWipes.ts). Run after every
 * sync settle and at launch; single-flight in the caller. For each:
 *
 *   1. If the membership it was armed for is no longer the user's latest (a
 *      re-invite landed before the erase ran — `isConversationClosed`), what
 *      the ENDED membership held is erased all the same, and nothing of the
 *      one that began since (`PAST_ERASE`): the departure still owes its erase,
 *      on every device — a device offline across the leave and the re-invite
 *      receives both at once, and used to keep the old content for good.
 *      A later confirmed end arms a new one.
 *   2. The files are collected FIRST — from the rows that name them — because
 *      step 4 deletes those rows, and then deleted. A file that cannot be
 *      deleted stops this conversation's erase: it stays armed and the next
 *      drain tries again, so nothing is left behind with no record of it. A
 *      blob another conversation also holds (a forward) is left to it: the
 *      decrypted copy is named by CID, so it is that conversation's file too.
 *   3. The cache-index entries of those files are dropped.
 *   4. ONE transaction re-checks step 1 (a re-invite may have committed in
 *      between), deletes every row of the conversation and stamps `wiped_at`.
 *      Kept: the conversation row as a tombstone (name, description and
 *      avatar cleared), and the user's own membership row as it is. Pairwise
 *      sessions, rosters and verifications belong to the PEER and stay.
 *   5. The conversation's topic is unsubscribed, and its plaintext dropped
 *      from memory. Its posted notifications, owed from step 4's commit, are
 *      taken down by `drainOwedNotificationDismissals`, run after every drain
 *      (and so at launch): durable, unlike a call after the commit.
 *
 * Every step is idempotent: a drain that dies part-way is redone whole.
 */

import { DROP_MESSAGE_RANGES_SQL, releaseMessageSeqs } from "@/data/repositories/messageRanges";
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import { isConversationClosed } from "@/data/repositories/conversationWipes";
import { ENDS_MEMBERSHIP_KEY } from "@/data/repositories/endsMembership";
import type { AttachmentFiles } from "./wipeFiles";
import { oweConversationAvatars } from "./fileEraseOwed";
import {
  OPEN_JOIN_REQUEST_SQL,
  restoreRoomsSql,
} from "@/data/repositories/ParticipantRoomRepositories";
import { GROUP_ADMIN_TOPIC_ENDED, groupAdminsTopic } from "@/data/repositories/GroupBanRepository";
import {
  CANCELLED_UPLOAD_JOB,
  deleteOutboxRows,
  OUTBOX_SETTLED_TOPIC,
} from "@/data/repositories/OutboxRepository";
import {
  releaseUnsentFilesOfConversation,
  type UnsentFilesOutbox,
} from "@/core/use-cases/attachments/attachmentClaim";
import {
  ERASURE_CHECKPOINT_OWED,
  recordErasureCheckpointOwed,
} from "@/infrastructure/db/erasureCheckpoint";

/** A row of `message_attachments`, as the erase reads it to find files. */
export interface WipeAttachmentRow {
  /**
   * Names the sealed file of a queued upload. Absent from a row
   * owed before it existed (`file_erase_owed.row_json`); such a row never had one.
   */
  attachment_id?: string;
  message_id: string;
  attachment_type: string;
  file_name: string | null;
  encrypted_file_url: string | null;
  mime_type: string | null;
  thumbnail_url: string | null;
  file_hash: string | null;
  client_local_path: string | null;
}

export interface WipeDeps {
  db: {
    getAllFresh<T>(sql: string, args?: readonly unknown[]): Promise<T[]>;
    runInTransaction<R>(fn: (tx: Tx) => Promise<R>): Promise<R>;
  };
  /**
   * The account's outbox: a file message of the conversation still on its way ends unsent with
   * the erase, and what its upload job claimed is released (`releaseUnsentFilesOfConversation`).
   */
  outbox: UnsentFilesOutbox;
  /**
   * The files written for an attachment row of `accountId`, by the writers' own
   * path functions — only paths inside what that account may erase.
   */
  filesOf(row: WipeAttachmentRow, accountId: string): AttachmentFiles;
  /** The account whose files are being written now (mediaPaths), or null. */
  mediaAccount(): string | null;
  /** Delete one file; resolves when it is gone (or was never there). */
  removeFile(path: string): Promise<void>;
  /** Drop cache-index entries (persistentCache) from `accountId`'s index. */
  forgetCacheKeys(keys: string[], accountId: string): Promise<void>;
  /** Stop receiving a topic (SyncEngine.unsubscribeTopic). */
  unsubscribe(topic: string): void;
  /** Drop the conversation's decrypted messages from in-memory caches. */
  forgetFromMemory(conversationId: string, messageIds: string[]): void;
  /**
   * Take down the conversation's posted notifications (`erasedChatNotifications.ts`): one left
   * standing opened the erased chat, empty. Resolves once the OS answered;
   * a refusal rejects, and the debt stays for the next drain (`drainOwedNotificationDismissals`).
   */
  dismissNotifications(conversationId: string): Promise<void>;
  now?: () => string;
}

interface OwedWipe {
  conversation_id: string;
  user_id: string;
  reason: string;
  /** The membership seq the erase was armed for — where the ended membership ends. */
  member_seq: number | null;
  armed_at: string;
}

interface WipeDrainResult {
  wiped: number;
  reopened: number;
  /** Conversations whose erase could not finish this time — still armed. */
  pending: number;
  /** Conversations whose erase threw — still armed, tried again next drain. */
  failed: number;
}

/** Statements that erase a conversation's rows, in dependency order. */
const ROW_ERASE: readonly string[] = [
  // Everything keyed by the conversation's messages.
  `DELETE FROM message_attachments WHERE message_id IN (SELECT message_id FROM messages WHERE conversation_id = ?)`,
  `DELETE FROM message_reactions WHERE message_id IN (SELECT message_id FROM messages WHERE conversation_id = ?)`,
  `DELETE FROM message_open_state WHERE message_id IN (SELECT message_id FROM messages WHERE conversation_id = ?)`,
  `DELETE FROM message_receipts WHERE conversation_id = ?`,
  `DELETE FROM message_pins WHERE conversation_id = ?`,
  `DELETE FROM messages WHERE conversation_id = ?`,
  // What this device held of it, as ranges: nothing now.
  DROP_MESSAGE_RANGES_SQL,
  // And the bodies a public group still owed a fetch: none now.
  `DELETE FROM message_fetches_owed WHERE conversation_id = ?`,
  // Its keys and its membership chain.
  `DELETE FROM sender_keys WHERE conversation_id = ?`,
  `DELETE FROM sender_key_recipients WHERE conversation_id = ?`,
  // What its held copies entitled and the wants of it answered (local 0330).
  `DELETE FROM group_copy_key_entitlements WHERE conversation_id = ?`,
  `DELETE FROM group_key_want_answers WHERE conversation_id = ?`,
  `DELETE FROM archive_keys WHERE conversation_id = ?`,
  `DELETE FROM archive_key_binding WHERE conversation_id = ?`,
  // What an own device's key package left to be judged and opened (migration 0362): the
  // claimed eras of its keys, and the reconcile it owes. Owed for an erased chat, the
  // arrival would wait on a conversation that no longer exists.
  `DELETE FROM archive_key_era_claims WHERE conversation_id = ?`,
  `DELETE FROM archive_open_owed WHERE conversation_id = ?`,
  // The links between those keys this device knew stood on the server. Not in
  // PAST_ERASE: a membership that ended and began again keeps its keys, and a link
  // is the group's row, which the server keeps when its writer leaves.
  `DELETE FROM archive_key_links_out WHERE conversation_id = ?`,
  // What was settled for this account's card in the group: a return settles again.
  `DELETE FROM group_cards_out WHERE conversation_id = ?`,
  `DELETE FROM group_state_links WHERE conversation_id = ?`,
  `DELETE FROM group_rekey_owed WHERE conversation_id = ?`,
  `DELETE FROM group_departure_owed WHERE conversation_id = ?`,
  // A sibling's group secret kept for its follow: the erase ends it.
  `DELETE FROM group_log_sibling_follows WHERE conversation_id = ?`,
  // A rejoin request owed to the unlock (migration 0322): nothing to ask now.
  `DELETE FROM group_log_rejoin_owed WHERE conversation_id = ?`,
  // Its place in this user's app.
  `DELETE FROM conversation_mutes WHERE conversation_id = ?`,
  `DELETE FROM conversation_pins WHERE conversation_id = ?`,
  `DELETE FROM conversation_backgrounds WHERE conversation_id = ?`,
  `DELETE FROM conversation_folder_items WHERE conversation_id = ?`,
  `DELETE FROM conversation_privacy_exceptions WHERE conversation_id = ?`,
  // The group's ban list as this device held it.
  `DELETE FROM group_bans WHERE conversation_id = ?`,
  // And the cursor of its admins' topic, where the list arrives.
  `DELETE FROM local_sync_state WHERE topic = 'group/' || ? || '/admins'`,
  `DELETE FROM call_history WHERE conversation_id = ?`,
  `DELETE FROM space_participants WHERE space_id IN (SELECT space_id FROM spaces WHERE conversation_id = ?)`,
  // Who muted whom in its Spaces.
  `DELETE FROM space_mutes WHERE space_id IN (SELECT space_id FROM spaces WHERE conversation_id = ?)`,
  `DELETE FROM space_video_mutes WHERE space_id IN (SELECT space_id FROM spaces WHERE conversation_id = ?)`,
  `DELETE FROM spaces WHERE conversation_id = ?`,
  // The room row of a room, and the rooms of a group (armed on their own).
  `DELETE FROM group_rooms WHERE conversation_id = ? OR parent_group_id = ?`,
  // A room delete of this device's that the erase cancels (its outbox row goes
  // below): the delete is never sent, so nothing on the server stands behind
  // its tombstone, which would refuse the room after a re-join. One the server
  // announced (local_row NULL) stays.
  `DELETE FROM group_room_tombstones WHERE parent_group_id = ? AND local_row IS NOT NULL`,
  // Where the sync stood on it.
  `DELETE FROM local_sync_state WHERE topic = 'conversation/' || ?`,
  // Never `group_log_invitations_in`: a re-invitation kept while the removal it follows was
  // still owed its erase is followed once the erase is carried out (`wipesCarriedOut`).
];

/**
 * The messages of the ENDED membership: sent before the departure that armed
 * the erase. By the message's own first seq on the conversation (an edit after
 * the departure moves `server_seq`, never `created_seq`), else — unsent, or an
 * erase armed without a seq — by when it was written.
 */
const PAST_MESSAGES = `conversation_id = ? AND (
  (COALESCE(created_seq, server_seq) IS NOT NULL AND ? IS NOT NULL
    AND COALESCE(created_seq, server_seq) <= ?)
  OR (COALESCE(created_seq, server_seq) IS NULL AND sent_at <= ?))`;
// A row with a seq is judged by its seq, never by `sent_at`: that is the
// sender's to choose, and would let one backdate a new message into the erase
// or post-date an old one out of it. Without the departure's seq (an erase armed
// before the membership row synced), only this device's own unsent rows — whose
// `sent_at` is this device's clock — are judged by time.

function pastArgs(wipe: OwedWipe): Array<string | number | null> {
  return [wipe.conversation_id, wipe.member_seq, wipe.member_seq, wipe.armed_at];
}

/**
 * The erase of a conversation the user is back in: what the ended membership
 * held, nothing of the one that began since. Its messages and all that hangs on
 * them; what it queued to send and never did; its call history; where the
 * sync stood, so the conversation is read afresh from
 * the server, which serves only what this membership may see.
 *
 * NOT its keys: the keys of the membership that began are among
 * them — a share is acknowledged and deleted on the server the moment it is
 * accepted, so a key erased here could never be fetched again, and the new
 * membership's messages would stay shut for good — and a device revocation's
 * owed re-key is this account's, in every group it is in now. The old content
 * they could open is gone, and a private group's server does not serve it again.
 * NOT its rooms, its members or its name — those belong to the membership now.
 */
/**
 * The outbox rows an erase cancels: the conversation's, queued before it was armed. Not what
 * announces the membership's end (ENDS_MEMBERSHIP_KEY: the members must still be told the account
 * left), and not an upload job told to end itself (its next run releases what it
 * claimed, and removes itself). Deleted with their deposit jobs (`deleteOutboxRows`): a copy
 * left behind outlived its row for good. Its `?`s are the conversation and when it was armed.
 */
const CANCELLED_OUTBOX_ROWS = `conversation_id = ? AND enqueued_at <= ?
  AND json_extract(payload, '$.${ENDS_MEMBERSHIP_KEY}') IS NOT 1
  AND NOT (${CANCELLED_UPLOAD_JOB("outbox")})`;

const PAST_ERASE: ReadonlyArray<{
  sql: string;
  args: (w: OwedWipe) => Array<string | number | null>;
}> = [
  ...[
    "message_attachments",
    "message_reactions",
    "message_open_state",
    "message_receipts",
    "message_pins",
  ].map(table => ({
    sql: `DELETE FROM ${table} WHERE message_id IN (SELECT message_id FROM messages WHERE ${PAST_MESSAGES})`,
    args: pastArgs,
  })),
  { sql: `DELETE FROM messages WHERE ${PAST_MESSAGES}`, args: pastArgs },
  {
    // The local copy of the chain, which ends before the departure. Not secret —
    // any member is served it — and it must go: "the chain moved" lives in
    // memory only, so after a restart this copy would verify and the next send
    // bind its key to the head from before the departure, which nobody else
    // accepts (`HrjLUae5`). Gone, the next send fetches.
    sql: `DELETE FROM group_state_links WHERE conversation_id = ?`,
    args: w => [w.conversation_id],
  },
  {
    // What was settled for this account's card before the departure: the server
    // dropped that row with the membership, so the return must write it again.
    sql: `DELETE FROM group_cards_out WHERE conversation_id = ?`,
    args: w => [w.conversation_id],
  },
  {
    // Departure debts recorded before it; one recorded since is the new one's.
    sql: `DELETE FROM group_departure_owed WHERE conversation_id = ? AND recorded_at <= ?`,
    args: w => [w.conversation_id, w.armed_at],
  },
  {
    // A room delete queued by the ended membership is cancelled with its
    // outbox row (below): the room still exists on the server, and the
    // membership now holds it, so it comes back here from its tombstone, and
    // the tombstone goes (0136). A delete made since is still queued, and its
    // tombstone stays.
    sql: restoreRoomsSql(`parent_group_id = ? AND deleted_at <= ?`),
    args: w => [w.conversation_id, w.armed_at],
  },
  {
    sql: `DELETE FROM group_room_tombstones
          WHERE parent_group_id = ? AND local_row IS NOT NULL AND deleted_at <= ?`,
    args: w => [w.conversation_id, w.armed_at],
  },
  {
    sql: `DELETE FROM call_history WHERE conversation_id = ? AND started_at <= ?`,
    args: w => [w.conversation_id, w.armed_at],
  },
  {
    sql: `DELETE FROM local_sync_state WHERE topic = 'conversation/' || ?`,
    args: w => [w.conversation_id],
  },
];

/** Erase every armed conversation. */
export async function drainConversationWipes(deps: WipeDeps): Promise<WipeDrainResult> {
  const owed = await deps.db.getAllFresh<OwedWipe>(
    `SELECT conversation_id, user_id, reason, member_seq, armed_at FROM conversation_wipes
     WHERE wiped_at IS NULL ORDER BY armed_at, conversation_id`,
  );
  const result: WipeDrainResult = { wiped: 0, reopened: 0, pending: 0, failed: 0 };
  // Who names what — built once per drain, on first need, and kept current as
  // each conversation is erased: one scan of the account's attachments, not
  // one per conversation (a group left with its rooms is several).
  const owners: Owners = {
    byAccount: null,
    writes: null,
    owed: new Set(owed.map(w => w.conversation_id)),
    names: new Map(),
  };
  for (const wipe of owed) {
    // Each on its own: the order is fixed, so one erase that throws on every
    // pass would otherwise hold every erase behind it for good. It stays armed
    // and is tried again by the next drain. The map may be mid-update: rebuilt.
    try {
      const outcome = await wipeOne(wipe, deps, owners);
      result[outcome] += 1;
    } catch (err) {
      result.failed += 1;
      owners.writes = null;
      logger.warn("conversation.wipe_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return result;
}

interface NotificationDrainResult {
  dismissed: number;
  /** Dismissals the OS refused: still owed, tried again by the next drain. */
  failed: number;
}

/**
 * Take down the posted notifications of every carried-out erase that still owes it (migration
 * 0261), one conversation at a time, and stamp each the OS answered. Run after every erase drain,
 * so at launch too: an app killed between an erase's commit and its dismissal, or a dismissal the
 * OS refused, is finished here. A refusal is named (never with the erased conversation's id) and
 * left owed; it does not hold the others.
 */
export async function drainOwedNotificationDismissals(
  deps: Pick<WipeDeps, "db" | "dismissNotifications" | "now">,
): Promise<NotificationDrainResult> {
  const owed = await deps.db.getAllFresh<{ conversation_id: string; wiped_at: string }>(
    `SELECT conversation_id, wiped_at FROM conversation_wipes
      WHERE wiped_at IS NOT NULL AND notifications_dismissed_at IS NULL
      ORDER BY wiped_at, conversation_id`,
  );
  const result: NotificationDrainResult = { dismissed: 0, failed: 0 };
  for (const row of owed) {
    try {
      await deps.dismissNotifications(row.conversation_id);
    } catch (err) {
      result.failed += 1;
      logger.warn("conversation.wipe_notifications_owed", {
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    const at = (deps.now ?? (() => new Date().toISOString()))();
    // Only the erase it was owed for: one armed again since (a new end) owes its own.
    // MUTATION: stamped before the OS answered — a kill or a refusal leaves the notification.
    await deps.db.runInTransaction(tx =>
      tx.execute(
        `UPDATE conversation_wipes SET notifications_dismissed_at = ?
          WHERE conversation_id = ? AND wiped_at = ? AND notifications_dismissed_at IS NULL`,
        [at, row.conversation_id, row.wiped_at],
      ),
    );
    result.dismissed += 1;
  }
  return result;
}

/**
 * The paths and cache keys the conversations being erased name, with every
 * conversation that names each — through the very functions that name files.
 * Only those names are kept: a large account's other names would cost memory
 * and answer no question this drain asks.
 */
interface Owners {
  /** The account the map was built for; null until first needed. */
  byAccount: string | null;
  /**
   * The write connection's `total_changes()` the map is current as of — at its
   * build, then after each of this drain's own erases. Any other value means
   * something was written since (a forward landing mid-drain) and the map is
   * rebuilt rather than trusted.
   */
  writes: number | null;
  /** The conversations this drain erases. */
  owed: ReadonlySet<string>;
  names: Map<string, Set<string>>;
}

const WRITES_SO_FAR = `SELECT total_changes() AS n`;

type NamedRow = WipeAttachmentRow & { conversation_id: string };

function namesOf(files: AttachmentFiles): string[] {
  return [files.blob, files.message].flatMap(part => [...part.paths, ...part.cacheKeys]);
}

async function ownersFor(deps: WipeDeps, owners: Owners, accountId: string): Promise<Owners> {
  const writes = (await deps.db.getAllFresh<{ n: number }>(WRITES_SO_FAR))[0]?.n ?? null;
  if (owners.byAccount === accountId && writes !== null && owners.writes === writes) return owners;
  const rows = await deps.db.getAllFresh<NamedRow>(
    `SELECT m.conversation_id, ma.attachment_id, ma.message_id, ma.attachment_type, ma.file_name,
            ma.encrypted_file_url, ma.mime_type, ma.thumbnail_url, ma.file_hash,
            ma.client_local_path
     FROM message_attachments ma
     JOIN messages m ON m.message_id = ma.message_id`,
  );
  // The names in question: those the conversations being erased produce.
  const asked = new Set<string>();
  for (const row of rows) {
    if (owners.owed.has(row.conversation_id)) {
      namesOf(deps.filesOf(row, accountId)).forEach(n => asked.add(n));
    }
  }
  owners.names.clear();
  for (const row of rows) {
    for (const name of namesOf(deps.filesOf(row, accountId))) {
      if (!asked.has(name)) continue;
      let convs = owners.names.get(name);
      if (!convs) owners.names.set(name, (convs = new Set()));
      convs.add(row.conversation_id);
    }
  }
  owners.byAccount = accountId;
  owners.writes = writes;
  return owners;
}

async function wipeOne(
  wipe: OwedWipe,
  deps: WipeDeps,
  ownersCache: Owners,
): Promise<"wiped" | "reopened" | "pending"> {
  const { conversation_id: conversationId, user_id: userId } = wipe;

  // 1. Out of it, everything goes; back in it already, what the ended
  // membership held goes, and nothing of the one that began since.
  const fresh = {
    get: async <T>(sql: string, args?: readonly unknown[]): Promise<T | null> =>
      (await deps.db.getAllFresh<T>(sql, args))[0] ?? null,
  };
  const scope: "full" | "past" = (await isConversationClosed(fresh, conversationId))
    ? "full"
    : "past";

  // 2. Files first, from the rows that name them. Paths are named by the
  // account whose files are being written now; a drain that outlived its
  // account's stack (a switch under way) names nothing and waits.
  if (deps.mediaAccount() !== userId) return "pending";
  const ATTACHMENT_ROWS = `SELECT ma.attachment_id, ma.message_id, ma.attachment_type, ma.file_name, ma.encrypted_file_url,
            ma.mime_type, ma.thumbnail_url, ma.file_hash, ma.client_local_path
     FROM message_attachments ma
     JOIN messages m ON m.message_id = ma.message_id`;
  const attachments =
    scope === "full"
      ? await deps.db.getAllFresh<WipeAttachmentRow>(
          `${ATTACHMENT_ROWS} WHERE m.conversation_id = ?`,
          [conversationId],
        )
      : await deps.db.getAllFresh<WipeAttachmentRow>(
          `${ATTACHMENT_ROWS} WHERE m.message_id IN (SELECT message_id FROM messages WHERE ${PAST_MESSAGES})`,
          pastArgs(wipe),
        );
  // Back in it: what the membership that began since names stays — its rows
  // are not erased, and a file both name is theirs too.
  const keptNames = new Set<string>();
  if (scope === "past") {
    const kept = await deps.db.getAllFresh<WipeAttachmentRow>(
      `${ATTACHMENT_ROWS} WHERE m.conversation_id = ?
         AND m.message_id NOT IN (SELECT message_id FROM messages WHERE ${PAST_MESSAGES})`,
      [conversationId, ...pastArgs(wipe)],
    );
    for (const row of kept) {
      const files = deps.filesOf(row, userId);
      for (const part of [files.blob, files.message]) {
        part.paths.forEach(p => keptNames.add(p));
        part.cacheKeys.forEach(k => keptNames.add(k));
      }
    }
  }
  // What another conversation's rows name stays theirs — judged by the very
  // functions that name files, run over those rows: a forward of the same
  // blob, a thumbnail or file hash a sender pointed at someone else's content,
  // a file an older build named by only a prefix of its key. Any path or index
  // key another conversation would also produce is left.
  const owners = await ownersFor(deps, ownersCache, userId);
  const theirs = {
    has: (name: string) =>
      keptNames.has(name) ||
      [...(owners.names.get(name) ?? [])].some(conv => conv !== conversationId),
  };
  const paths = new Set<string>();
  const cacheKeys = new Set<string>();
  let refused = 0;
  for (const row of attachments) {
    const files = deps.filesOf(row, userId);
    refused += files.refused;
    for (const part of [files.blob, files.message]) {
      part.paths.forEach(p => theirs.has(p) || paths.add(p));
      part.cacheKeys.forEach(k => theirs.has(k) || cacheKeys.add(k));
    }
  }
  // A path a row named that may not be erased (outside the account, or one
  // that would not name exactly its file) is left — and counted, not dropped
  // without a trace: the row that named it is about to go.
  if (refused > 0) logger.warn("conversation.wipe_paths_refused", { count: refused });
  try {
    for (const path of paths) await deps.removeFile(path);
  } catch (err) {
    // Stays armed; the next drain tries again. The rows that name the files
    // are still here for it to find them.
    // No conversation id: the id of a conversation erased from this device is
    // not the log's to keep.
    logger.warn("conversation.wipe_files_pending", {
      error: err instanceof Error ? err.message : String(err),
    });
    return "pending";
  }

  // 3. The index entries of what is gone — in this account's index.
  if (cacheKeys.size > 0) await deps.forgetCacheKeys([...cacheKeys], userId);
  const messageIds = (
    scope === "full"
      ? await deps.db.getAllFresh<{ message_id: string }>(
          `SELECT message_id FROM messages WHERE conversation_id = ?`,
          [conversationId],
        )
      : await deps.db.getAllFresh<{ message_id: string }>(
          `SELECT message_id FROM messages WHERE ${PAST_MESSAGES}`,
          pastArgs(wipe),
        )
  ).map(r => r.message_id);

  // 4. Every row, one transaction.
  const at = (deps.now ?? (() => new Date().toISOString()))();
  let writesAfter: number | null = null;
  const erased = await deps.db.runInTransaction(async tx => {
    // How far this account's own sender chains had come, kept past the erase
    // (migration 0091): a re-join continues above it, where the other members
    // — who still hold the old chain — read a rotation and not a replay.
    // Before EITHER erase: both delete this account's chains.
    await tx.execute(
      `INSERT INTO own_sender_epoch_floor (conversation_id, sender_device_id, epoch)
       SELECT conversation_id, sender_device_id, MAX(epoch) FROM sender_keys
        WHERE conversation_id = ? AND sender_user_id = ?
        GROUP BY conversation_id, sender_device_id
       ON CONFLICT(conversation_id, sender_device_id) DO UPDATE SET
         epoch = MAX(own_sender_epoch_floor.epoch, excluded.epoch)`,
      [conversationId, userId],
    );
    // Back in it — already, or by a re-invite that committed while the files
    // went: the past only, and the intent is spent.
    if (scope === "past" || !(await isConversationClosed(tx, conversationId))) {
      // The ended membership's positions are no longer held; what
      // the membership that began since holds keeps its ranges. Read before the
      // rows go, through the same predicate that removes them.
      await releaseMessageSeqs(
        tx,
        await tx.getAll<{ conversation_id: string; created_seq: number | null }>(
          `SELECT conversation_id, created_seq FROM messages WHERE ${PAST_MESSAGES}`,
          pastArgs(wipe),
        ),
      );
      // The ended membership's file messages still on their way end unsent: what their jobs
      // claimed is released, before their rows go.
      await releaseUnsentFilesOfConversation(conversationId, tx, deps.outbox, wipe.armed_at);
      for (const step of PAST_ERASE) await tx.execute(step.sql, step.args(wipe));
      // Queued by the ended membership and never sent — on a device offline across
      // the leave and the re-invite, it would go out after the return.
      await deleteOutboxRows(tx, CANCELLED_OUTBOX_ROWS, [conversationId, wipe.armed_at]);
      // The header's waiting count reads again (ST-1): those rows wait for nothing now.
      tx.emit(OUTBOX_SETTLED_TOPIC);
      await dropIntent(conversationId)(tx);
      // The erased pages' earlier images: a checkpoint owed durably.
      tx.emit(ERASURE_CHECKPOINT_OWED);
      tx.emit("conversations_changed", { conversationId });
      tx.emit(`messages_changed:${conversationId}`, { conversationId });
      return false;
    }
    // Nothing else was written since the map was built (writes serialize on
    // this transaction): it stays current through this erase's own deletes.
    const writesBefore = (await tx.get<{ n: number }>(WRITES_SO_FAR))?.n ?? null;
    const mapCurrent = writesBefore !== null && writesBefore === owners.writes;
    for (const sql of ROW_ERASE) {
      // Every placeholder is this conversation's id.
      const places = sql.split("?").length - 1;
      await tx.execute(sql, Array<string>(places).fill(conversationId));
    }
    // Only what was queued before it was armed: a re-request since is not cancelled.
    // ...except what announces the membership's end (ENDS_MEMBERSHIP_KEY): the members
    // must still be told the account left.
    // MUTATION: deleted with the rest — the leave never reaches the members.
    // A file message still on its way ends unsent: what its job claimed is released first, and a
    // job that may have a claim in the air is kept to end itself.
    // MUTATION: no release — an erased chat's photo keeps its files claimed for months.
    await releaseUnsentFilesOfConversation(conversationId, tx, deps.outbox, wipe.armed_at);
    await deleteOutboxRows(tx, CANCELLED_OUTBOX_ROWS, [conversationId, wipe.armed_at]);
    tx.emit(OUTBOX_SETTLED_TOPIC);
    await tx.execute(
      `DELETE FROM conversation_participants WHERE conversation_id = ? AND user_id != ?`,
      [conversationId, userId],
    );
    // This user's own row is left as it is: closed already (the fact that
    // armed the wipe closed it), or a re-request written since, which the
    // server has yet to answer and must not be cancelled here.
    await oweConversationAvatars(tx, userId, conversationId, at); // before they are cleared
    // A re-request written since keeps what discovery shows anyone of a public
    // group (name, descriptions, avatar, slug): the card the request laid, which
    // the server serves a requester too. Without it the Requests screen's Sent row
    // and the request's own screens drew a nameless group. Everything only a
    // member holds goes all the same.
    // MUTATION: the card cleared under an open request — Sent says "Group".
    const keepCard =
      (await tx.get<{ one: number }>(
        `SELECT 1 AS one FROM conversation_participants
          WHERE conversation_id = ? AND user_id = ? AND ${OPEN_JOIN_REQUEST_SQL}
            AND EXISTS (SELECT 1 FROM conversations
                         WHERE conversation_id = ? AND COALESCE(is_public, 0) = 1)`,
        [conversationId, userId, conversationId],
      )) !== null;
    await tx.execute(
      `UPDATE conversations
       SET name = CASE WHEN ? = 1 THEN name END,
           description = CASE WHEN ? = 1 THEN description END,
           avatar_url = CASE WHEN ? = 1 THEN avatar_url END,
           public_avatar_cid = CASE WHEN ? = 1 THEN public_avatar_cid END,
           public_description = CASE WHEN ? = 1 THEN public_description END,
           slug = CASE WHEN ? = 1 THEN slug END,
           avatar_encryption_key = NULL, last_message_at = NULL, background_id = NULL
       WHERE conversation_id = ?`,
      [...Array<number>(6).fill(keepCard ? 1 : 0), conversationId],
    );
    // Its posted notifications are owed a dismissal from this commit on (migration 0261): the
    // dismissal is the OS's and runs after the commit, so an app killed in between, or a refusal,
    // leaves the debt here for the next drain instead of the notification for good.
    await tx.execute(
      `UPDATE conversation_wipes SET wiped_at = ?, notifications_dismissed_at = NULL
        WHERE conversation_id = ? AND wiped_at IS NULL`,
      [at, conversationId],
    );
    // The erased pages' earlier images: a checkpoint owed durably, beside the
    // drain's own immediate one, so a kill between this commit and that checkpoint loses none
    // (the next open runs it). Written here, not by an emit LocalDb answers after this callback:
    // the write count read below must include it, or the attachment map is never current.
    await recordErasureCheckpointOwed(tx, at);
    tx.emit("conversations_changed", { conversationId });
    tx.emit(`messages_changed:${conversationId}`, { conversationId });
    // The participants went (and this account's row was closed when the wipe was
    // armed): the open chat of this conversation hears it, finds no role left and
    // leaves.
    tx.emit(`participants_changed:${conversationId}`, { conversationId });
    // ROW_ERASE dropped its admins' topic cursor: the engine stops syncing it now,
    // not at the next boot (a deleted group's admins' topic was
    // asked for, and refused, until a restart).
    tx.emit(GROUP_ADMIN_TOPIC_ENDED, { conversationId, topic: groupAdminsTopic(conversationId) });
    if (mapCurrent) writesAfter = (await tx.get<{ n: number }>(WRITES_SO_FAR))?.n ?? null;
    return true;
  });
  if (!erased) {
    // The old content's plaintext goes from memory too; the conversation stays
    // subscribed — the user is in it.
    owners.writes = null;
    deps.forgetFromMemory(conversationId, messageIds);
    return "reopened";
  }
  // Its rows are gone: what it named is no longer its, for the next erase —
  // and the map is current as of this erase, or (something else was written
  // meanwhile) rebuilt by the next one.
  for (const convs of owners.names.values()) convs.delete(conversationId);
  owners.writes = writesAfter;

  // 5. Nothing more to hear on it. Its notifications are owed (step 4) and taken down by
  // `drainOwedNotificationDismissals`, which the caller runs after every drain.
  deps.unsubscribe(`conversation/${conversationId}`);
  deps.forgetFromMemory(conversationId, messageIds);
  return "wiped";
}

/** Drop an armed intent the user's membership has moved past. */
function dropIntent(conversationId: string) {
  return async (tx: Tx): Promise<void> => {
    await tx.execute(
      `DELETE FROM conversation_wipes WHERE conversation_id = ? AND wiped_at IS NULL`,
      [conversationId],
    );
  };
}
