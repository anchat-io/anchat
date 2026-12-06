/**
 * BlockRepository — every block on this device: of a person, a group, or a
 * person's calls (migration 0185).
 *
 * A person's calls blocked is the account's own `call-block` record: `call_blocks` is its projection (recordProjections.ts), read here and
 * written nowhere here, and no server op or event names it.
 *
 * A block is the state of a pair — ONE row per (owner, target) in user_blocks /
 * group_blocks, no id and no tombstone. The server judges every
 * change by what its device knew (`base_seq`, outboxVersion.ts): a late block of
 * a pair another device unblocked since is refused `stale_write`, and this
 * device converges to the server's state — by the events of the owner's blocks
 * topic it reads, and by the blocks reconcile.
 *
 * `server_seq` on this user's own rows tells two facts apart: NULL is a block
 * this device made and the server has not answered, a number the server's copy
 * at that seq of their blocks topic (the ack and the live apply stamp it).
 * Another's block of this user carries none — the blocker's counter is not
 * theirs to watch. The blocks reconcile (reconcileBlocks.ts) settles every row
 * against the server.
 *
 * What an event, an ack or a reconcile may do to a row:
 *  - a block (`applyActive`) is laid in last-writer-wins on the seq, and never
 *    over this device's own unblock still on its way: the pair reads as the user
 *    left it until the server has answered;
 *  - an unblock (`applyEnded`) removes only a row older than its seq, never the
 *    device's own unanswered block (NULL): that one is judged by its own op, and
 *    a refusal as stale hands the pair back to the server's state
 *    (dropRefusedBlock, then the reconcile).
 * Statements are written out per kind in blockSql.ts, so db-lint checks each.
 *
 * Emits `blocked_changed:<uid>` for a person or a group (both sides of a person
 * block). A calls block's `call_blocked_changed:<blocker>` is its projection's.
 */

import type { Tx } from "@/infrastructure/db";
import { BLOCK_SQL as SQL } from "./blockSql";
import { isUserPurged } from "./purgedUsers";

export type BlockKind = "USER" | "GROUP";

/** One pair's block: whose, of what, and when its current state began. */
export interface BlockPair {
  kind: BlockKind;
  owner_user_id: string;
  target_id: string;
  at: string;
  server_seq: number | null;
}

/** Settings → Blocked Users: one row per pair. */
export interface BlockedUserListItem {
  blocker_user_id: string;
  blocked_user_id: string;
  /** The other party: the one blocked, or (listWhoBlockedUser) the blocker. */
  user_id: string;
  blocked_at: string;
  username: string | null;
  display_name: string | null;
  profile_picture_url: string | null;
  avatar_encryption_key: string | null;
  /** The username the handle check (verifyHandle) confirmed: the handle is drawn only while it equals `username`. */
  handle_verified_for: string | null;
}

/** Settings → Blocked Groups: one row per group. */
export interface BlockedGroupListItem {
  conversation_id: string;
  blocked_at: string;
  name: string | null;
  avatar_url: string | null;
  public_avatar_cid: string | null;
  description: string | null;
}

/** A row the reconcile weighs against the server's set. */
export interface HeldBlock {
  kind: BlockKind;
  owner: string;
  target: string;
  server_seq: number | null;
}

interface DbHandle {
  get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

function emitChanged(tx: Tx, kind: BlockKind, owner: string, target: string): void {
  tx.emit(`blocked_changed:${owner}`);
  if (kind === "USER") tx.emit(`blocked_changed:${target}`);
}

/** A vanished person's blocks are never learned again. */
async function namesPurgedUser(
  tx: Tx,
  b: Pick<BlockPair, "kind" | "owner_user_id" | "target_id">,
): Promise<boolean> {
  if (b.kind === "GROUP") return isUserPurged(tx, b.owner_user_id);
  return (await isUserPurged(tx, b.owner_user_id)) || (await isUserPurged(tx, b.target_id));
}

/** The kinds of block the server still holds: a person's block is the
 *  account's own record, and so are a person's calls blocked. */
export type ServerBlockKind = Exclude<BlockKind, "USER">;

/** The op that sets (end=false) or clears (end=true) a pair of `kind`: the one
 *  place that names them, for the outbox lookups below. */
const BLOCK_OP: Record<ServerBlockKind, { set: string; clear: string }> = {
  GROUP: { set: "block.group", clear: "block.group-remove" },
};

type Intent = Omit<BlockPair, "server_seq">;

/** A kind the server holds. A person block reaching an op lookup is a bug: it is a record. */
function serverKind(kind: BlockKind): ServerBlockKind {
  if (kind === "USER") throw new Error("a person block is the account's record, with no op");
  return kind;
}

export class BlockRepository {
  constructor(private readonly db: DbHandle) {}

  // ── Reads (render path) ────────────────────────────────────────────────

  /**
   * Read through the write connection. Every caller decides on it — whether a
   * call may ring, whether the composer is shut — and most ask right after a
   * `blocked_changed`, when the read connection can still hold the row the
   * unblock just deleted. The chat stayed "You blocked this user"
   * after an unblock from the profile it was opened over.
   */
  async isUserBlocked(blocker: string, blocked: string): Promise<boolean> {
    return !!(await this.db.getFresh<{ c: number }>(
      `SELECT 1 AS c FROM user_blocks WHERE blocker_user_id = ? AND blocked_user_id = ? LIMIT 1`,
      [blocker, blocked],
    ));
  }

  /** Whether `blocker` blocked `blocked`'s calls: the `call-block` record's projection. */
  async isCallBlocked(blocker: string, blocked: string): Promise<boolean> {
    return !!(await this.db.get<{ c: number }>(
      `SELECT 1 AS c FROM call_blocks WHERE blocker_user_id = ? AND blocked_user_id = ? LIMIT 1`,
      [blocker, blocked],
    ));
  }

  /** The people `owner` blocks. LEFT JOIN: a person whose profile is not
   *  synced still appears, and stays unblockable. */
  async listBlockedUsers(owner: string): Promise<BlockedUserListItem[]> {
    return this.db.getAll<BlockedUserListItem>(
      `SELECT b.blocker_user_id, b.blocked_user_id, b.blocked_user_id AS user_id,
              b.blocked_at,
              u.username, u.display_name, u.profile_picture_url,
              u.avatar_encryption_key, u.handle_verified_for
         FROM user_blocks b
         LEFT JOIN users u ON u.user_id = b.blocked_user_id
        WHERE b.blocker_user_id = ?
        ORDER BY b.blocked_at DESC`,
      [owner],
    );
  }

  /** The people who block `self` — hidden from self's lists ("invisible when
   *  blocked"). */
  async listWhoBlockedUser(self: string): Promise<BlockedUserListItem[]> {
    return this.db.getAll<BlockedUserListItem>(
      `SELECT b.blocker_user_id, b.blocked_user_id, b.blocker_user_id AS user_id,
              b.blocked_at,
              u.username, u.display_name, u.profile_picture_url,
              u.avatar_encryption_key, u.handle_verified_for
         FROM user_blocks b
         LEFT JOIN users u ON u.user_id = b.blocker_user_id
        WHERE b.blocked_user_id = ?
        ORDER BY b.blocked_at DESC`,
      [self],
    );
  }

  /** The groups `userId` blocks. A group's row may be gone locally (deleted,
   *  erased) while the block persists — LEFT JOIN keeps it unblockable. The
   *  name is the block's own (migration 0100): the erase of a group this user
   *  left clears the conversation's. */
  async listBlockedGroups(userId: string): Promise<BlockedGroupListItem[]> {
    return this.db.getAll<BlockedGroupListItem>(
      // A private group's block is the account's own `group-block` record,
      // projected into `group_blocks`. The record is the truth: a block whose projected row
      // is missing (the public groups' unblock deleted it) is still
      // listed, so it can still be lifted.
      // MUTATION: `group_blocks` alone — a private block with no row can never be unblocked.
      `SELECT gb.conversation_id, gb.blocked_at,
              gb.name, c.avatar_url, c.public_avatar_cid, c.description
         FROM group_blocks gb
         LEFT JOIN conversations c ON c.conversation_id = gb.conversation_id
        WHERE gb.user_id = ?
       UNION ALL
       SELECT r.key AS conversation_id, NULL AS blocked_at,
              json_extract(r.body, '$.name') AS name,
              c.avatar_url, c.public_avatar_cid, c.description
         FROM account_records_local r
         LEFT JOIN conversations c ON c.conversation_id = r.key
        WHERE r.kind = 'group-block' AND r.deleted = 0
          AND json_extract(r.body, '$.blocked') = 1
          AND NOT EXISTS (SELECT 1 FROM group_blocks gb2
                           WHERE gb2.user_id = ? AND gb2.conversation_id = r.key)
        ORDER BY blocked_at DESC`,
      [userId, userId],
    );
  }

  // ── This device's intents (use cases, inside their transaction) ────────

  /** The pair stands blocked on this device: the server's, or this device's own. */
  async isStanding(kind: BlockKind, owner: string, target: string, tx: Tx): Promise<boolean> {
    return !!(await tx.get<{ server_seq: number | null }>(SQL[kind].find, [owner, target]));
  }

  /** A block this device just made, before the server has it. */
  async addIntent(b: Intent, tx: Tx): Promise<void> {
    await tx.execute(SQL[b.kind].addIntent, [b.owner_user_id, b.target_id, b.at]);
    if (b.kind === "GROUP") await this.keepGroupName(b, tx);
    emitChanged(tx, b.kind, b.owner_user_id, b.target_id);
  }

  /**
   * Keep the group's name with its block (migration 0100): from
   * the conversation this device holds now — the invitation, before the
   * leave's erase clears it — or, given, from the server's copy (the blocks
   * reconcile, which knows it for a device that never held the conversation).
   * The server's word — the name recorded when the block was made (migration
   * 0101) — replaces; the local copy only fills a block with none.
   */
  async keepGroupName(
    b: Pick<BlockPair, "owner_user_id" | "target_id">,
    tx: Tx,
    serverName?: string | null,
  ): Promise<void> {
    if (serverName) {
      await tx.execute(
        `UPDATE group_blocks SET name = ? WHERE user_id = ? AND conversation_id = ?`,
        [serverName, b.owner_user_id, b.target_id],
      );
      return;
    }
    await tx.execute(
      `UPDATE group_blocks
          SET name = (SELECT c.name FROM conversations c
                       WHERE c.conversation_id = group_blocks.conversation_id)
        WHERE user_id = ? AND conversation_id = ? AND name IS NULL
          AND EXISTS (SELECT 1 FROM conversations c
                       WHERE c.conversation_id = group_blocks.conversation_id
                         AND c.name IS NOT NULL AND c.name != '')`,
      [b.owner_user_id, b.target_id],
    );
  }

  /** An unblock this device just made, before the server has it. */
  async endIntent(b: Intent, tx: Tx): Promise<void> {
    await tx.execute(SQL[b.kind].remove, [b.owner_user_id, b.target_id]);
    emitChanged(tx, b.kind, b.owner_user_id, b.target_id);
  }

  /** A block the server refused for good: it will never land, so it goes. A
   *  copy the server already holds (stamped) is the server's, and stays. An
   *  unblock refused for good removes nothing here: its row went when the user
   *  unblocked, and the reconcile that follows brings back what the server holds. */
  async dropIntent(b: Intent, tx: Tx): Promise<void> {
    // A newer block of the pair still on its way owns the intent row now.
    if (!(await this.carriesSet(serverKind(b.kind), b.owner_user_id, b.target_id, tx))) {
      await tx.execute(SQL[b.kind].removeIntent, [b.owner_user_id, b.target_id]);
    }
    emitChanged(tx, b.kind, b.owner_user_id, b.target_id);
  }

  // ── The server's copy (live apply, ack, reconcile) ─────────────────────

  /**
   * The server holds the pair blocked (an event, the reconcile). Never over
   * this device's own unblock still on its way: the user ended it here, and
   * the server's answer to that unblock settles the pair. A purged person's
   * block is not learned.
   */
  async applyActive(b: BlockPair, tx: Tx): Promise<void> {
    if (await namesPurgedUser(tx, b)) return;
    if (await this.carriesClear(serverKind(b.kind), b.owner_user_id, b.target_id, tx)) return;
    await tx.execute(SQL[b.kind].applyActive, [b.owner_user_id, b.target_id, b.at, b.server_seq]);
    if (b.kind === "GROUP") await this.keepGroupName(b, tx);
    emitChanged(tx, b.kind, b.owner_user_id, b.target_id);
  }

  /**
   * The server answered this device's own block: its seq lands on the intent.
   * Only on a row that is there — a user who unblocked since has none, and an
   * ack must not bring the block back.
   */
  async stampOwn(b: BlockPair, tx: Tx): Promise<void> {
    if (b.server_seq === null) throw new Error("stampOwn: an answer to a block carries a seq");
    await tx.execute(SQL[b.kind].stampOwn, [
      b.server_seq,
      b.owner_user_id,
      b.target_id,
      b.server_seq,
    ]);
    emitChanged(tx, b.kind, b.owner_user_id, b.target_id);
  }

  /**
   * The server holds the pair unblocked. Another's unblock of this user (no
   * seq: their counter is not this user's to watch) removes the row; the
   * owner's own unblock — an event, or the answer to this device's — removes a
   * row older than its seq, never this device's unanswered block (NULL) and
   * never a block decided after it.
   */
  async applyEnded(b: BlockPair, tx: Tx): Promise<void> {
    if (await namesPurgedUser(tx, b)) return;
    if (b.server_seq === null) {
      await tx.execute(SQL[b.kind].remove, [b.owner_user_id, b.target_id]);
    } else {
      await tx.execute(SQL[b.kind].removeOlderThan, [b.owner_user_id, b.target_id, b.server_seq]);
    }
    emitChanged(tx, b.kind, b.owner_user_id, b.target_id);
  }

  /** This device's own unblock of the pair is still on its way (not yet answered). */
  async carriesClear(
    kind: ServerBlockKind,
    owner: string,
    target: string,
    tx: Tx,
  ): Promise<boolean> {
    return !!(await tx.get<{ c: number }>(SQL[kind].carried, [
      BLOCK_OP[kind].clear,
      owner,
      target,
    ]));
  }

  /** This device's own block of the pair is on its way, or answered and not yet settled. */
  async carriesSet(kind: ServerBlockKind, owner: string, target: string, tx: Tx): Promise<boolean> {
    return !!(await tx.get<{ c: number }>(SQL[kind].carriedOrSettling, [
      BLOCK_OP[kind].set,
      owner,
      target,
    ]));
  }

  // ── What the reconcile weighs ──────────────────────────────────────────

  /** Every row naming `selfId`: theirs of every kind, and others' person
   *  blocks of them. */
  async held(selfId: string, tx: Tx): Promise<HeldBlock[]> {
    return tx.getAll<HeldBlock>(
      `SELECT 'USER' AS kind, blocker_user_id AS owner, blocked_user_id AS target, server_seq
         FROM user_blocks WHERE blocker_user_id = ? OR blocked_user_id = ?
       UNION ALL
       SELECT 'GROUP', user_id, conversation_id, server_seq FROM group_blocks WHERE user_id = ?
          -- A PRIVATE group's block is the account's own \`group-block\` record,
          -- projected into this table. The server never lists it, so a reconcile that weighed
          -- it would delete a block the account made: it is the record's, never reconciled.
          AND NOT EXISTS (SELECT 1 FROM account_records_local r
                           WHERE r.kind = 'group-block' AND r.key = group_blocks.conversation_id
                             AND r.deleted = 0)`,
      [selfId, selfId, selfId],
    );
  }

  /** Drop one row the reconcile found the server no longer holds. */
  async forget(row: HeldBlock, tx: Tx): Promise<void> {
    await tx.execute(SQL[row.kind].forget, [row.owner, row.target]);
  }

  /** A deleted group's blocks go with it (conversation.deleted): otherwise
   *  Blocked Groups keeps an "Unknown Group" row nobody can act on. */
  async deleteForConversation(conversationId: string, tx: Tx): Promise<void> {
    const affected = await tx.getAll<{ user_id: string }>(
      `SELECT DISTINCT user_id FROM group_blocks WHERE conversation_id = ?`,
      [conversationId],
    );
    await tx.execute(`DELETE FROM group_blocks WHERE conversation_id = ?`, [conversationId]);
    for (const { user_id } of affected) tx.emit(`blocked_changed:${user_id}`);
  }
}

export { purgeBlocksOf } from "./blockSql";
