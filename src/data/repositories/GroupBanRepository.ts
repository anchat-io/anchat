/**
 * GroupBanRepository — a group's ban list as this device holds it (migration
 * 0188).
 *
 * A ban is the state of a (group, person) pair: one row, deleted by the unban,
 * no id and no tombstone. It is the group's fact and not anyone's personal
 * block: it lives in its own table, and blocking a person never writes here nor
 * banning writes a block. The rows are read by the admins' "Banned" list; a
 * plain member's device holds none (the admins' topic carries them, which the
 * server serves to the group's owner and admins alone).
 *
 * `server_seq` tells two facts apart: NULL is a ban this device made and the
 * server has not confirmed, a number is the server's copy at that seq of the
 * group's topic. What an event, a snapshot or a refusal may do to a row:
 *
 *  - a ban event (`applyBanSet`) is laid in last-writer-wins on the seq, and
 *    never over this device's own unban still on its way: the pair reads as the
 *    user left it until the server has answered;
 *  - a lifting (`applyBanLifted`) removes a row confirmed at or below its seq,
 *    and a row this device made and the server has not answered (NULL) — unless
 *    the ban that row stands for is still on its way (`carriesBan`): that one is
 *    judged by its own op, and a refusal hands the pair back
 *    (`dropRefusedIntent`, then the server's events);
 *  - a snapshot (`replaceForConversation`) states the whole list of a group.
 *
 * Emits `group_bans_changed:<conversationId>`.
 */

import type { Tx } from "@/infrastructure/db";
import { isConversationClosed } from "./conversationWipes";
import { dropOthersOpenJoinRequests } from "./ParticipantRoomRepositories";
import { acceptedMemberOfSql } from "@/data/sql/acceptedMember";

/** One person banned from one group. */
export interface GroupBanRow {
  conversation_id: string;
  user_id: string;
  banned_by: string;
  /** The server's clock, in milliseconds. */
  banned_at: number;
  /** NULL: made on this device, not yet answered. */
  server_seq: number | null;
}

/**
 * A ban beside what this device knows of the person, for the admins' list, and of
 * the admin who banned them ("Banned by Maria · 3 Nov"). The
 * banning admin's columns are the ones `knownPeerName` reads (a display name, else
 * a verified handle only; "an admin" without either, `bannedLine.ts`); a screen
 * never draws `banned_by_username` itself (`tests/specs/group-ban-who-when.test.ts`).
 */
export interface BannedPerson extends GroupBanRow {
  display_name: string | null;
  username: string | null;
  handle_verified_for: string | null;
  profile_state: string | null;
  profile_picture_url: string | null;
  avatar_encryption_key: string | null;
  banned_by_display_name: string | null;
  banned_by_username: string | null;
  banned_by_handle_verified_for: string | null;
  banned_by_profile_state: string | null;
  banned_by_deleted_at: string | null;
}

interface DbHandle {
  get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

/** The op that sets (`ban`) or clears (`unban`) a pair — the one place that names them, for the outbox lookup. */
export const GROUP_BAN_OP = "group.ban";
export const GROUP_UNBAN_OP = "group.unban";
export const isGroupBanOp = (op: string): boolean => op === GROUP_BAN_OP || op === GROUP_UNBAN_OP;

/**
 * The group's ADMINS' topic: where its ban events ride, where its join requests'
 * events ride (a pending request is admins-only data, as a ban is), and
 * where the `group-ban` decisions live (`base_seq` is its cursor). Readable by the group's owner and
 * admins alone, judged by the server at every read — a member's device never
 * receives a ban row. Named `group/…`, never
 * `conversation/<id>/…`, which the server reads as "any participant".
 */
export const groupAdminsTopic = (conversationId: string): string =>
  `group/${conversationId}/admins`;

/** Emitted (post-commit) when this device becomes an admin of a group: its admins' topic is to be synced from 0. */
export const GROUP_ADMIN_TOPIC_STARTED = "group_admin_topic_started";
/** Emitted (post-commit) when it stops being one: the topic is dropped. */
export const GROUP_ADMIN_TOPIC_ENDED = "group_admin_topic_ended";
/**
 * Emitted (post-commit) when this device learns from an applied promotion that it
 * administers a group: the group's open join requests are to be read
 * as the server holds them now (`reconcileGroupJoinRequests`). The admins' topic's
 * replay from 0 brings only what its events log still keeps (a week), and nothing
 * of a request opened before its events moved to that topic.
 */
export const GROUP_JOIN_REQUESTS_WANTED = "group_join_requests_wanted";

/** Whether the conversation is in the server's order (a public group), as this device holds it. */
async function isServerGroup(tx: Tx, conversationId: string): Promise<boolean> {
  const row = await tx.get<{ seq_domain: string }>(
    `SELECT seq_domain FROM conversations WHERE conversation_id = ?`,
    [conversationId],
  );
  return row?.seq_domain === "server";
}

/**
 * This account is an owner or admin of the group: its admins' topic is
 * registered at `atSeq` — 0, or the tip a snapshot read the group's bans and requests at,
 * which already holds everything at or below it — (a cursor that is already there is kept)
 * and the engine is told to sync it. Idempotent: nothing is emitted for a topic already
 * registered. Called where the device learns the role — a promotion it applies,
 * a snapshot that states the group's list. Answers whether it registered the
 * topic now (the caller that learned it from a promotion then asks for the
 * group's open requests, GROUP_JOIN_REQUESTS_WANTED).
 */
export async function startAdminTopic(tx: Tx, conversationId: string, atSeq = 0): Promise<boolean> {
  // Only a group the server holds has an admins' topic: a private group's bans and
  // requests are deposits among its admins, and the router refuses the topic
  // of a group it does not know (`sync.subscription_refused`).
  if (!(await isServerGroup(tx, conversationId))) return false;
  const topic = groupAdminsTopic(conversationId);
  const held = await tx.get<{ c: number }>(`SELECT 1 AS c FROM local_sync_state WHERE topic = ?`, [
    topic,
  ]);
  if (held) return false;
  await tx.execute(`INSERT INTO local_sync_state (topic, last_seq) VALUES (?, ?)`, [topic, atSeq]);
  tx.emit(GROUP_ADMIN_TOPIC_STARTED, { conversationId, topic });
  return true;
}

/**
 * Every group this account owns or administers, as this device holds it, has its
 * admins' topic registered: since a group's
 * join requests ride that topic alone, an owner whose device registered it by none
 * of the events above (a group it created, a role it already held, a list
 * it never opened) received no request at all; and a topic held for a group it no
 * longer administers (or a room) is dropped. Run once at boot in one
 * transaction; answers the groups whose topic it registered now, so the caller asks
 * for their open requests as the server holds them (GROUP_JOIN_REQUESTS_WANTED),
 * the topic's replay keeping only a week.
 */
export async function followHeldAdminTopics(tx: Tx, selfUserId: string): Promise<string[]> {
  const rows = await tx.getAll<{ conversation_id: string }>(
    `SELECT p.conversation_id
       FROM conversation_participants p
       JOIN conversations c ON c.conversation_id = p.conversation_id
      WHERE p.user_id = ?
        AND p.role IN ('OWNER','ADMIN')
        AND p.left_at IS NULL
        AND ${acceptedMemberOfSql("p")}
        AND c.conversation_type = 'GROUP'
        AND c.deleted_at IS NULL
        -- Only a group the server holds has one (a private group's is no topic).
        AND c.seq_domain = 'server'
        -- A room has no admins' topic: its bans and requests are its group's.
        AND NOT EXISTS (SELECT 1 FROM group_rooms gr WHERE gr.conversation_id = p.conversation_id)`,
    [selfUserId],
  );
  const admin = new Set(rows.map(r => r.conversation_id));
  // Both ways: a topic held for a group this account no longer administers (a
  // room, a role lost while this device was away) is dropped, so the engine stops
  // asking for a topic the server refuses.
  const held = await tx.getAll<{ topic: string }>(
    `SELECT topic FROM local_sync_state WHERE topic LIKE 'group/%/admins'`,
  );
  for (const h of held) {
    const id = h.topic.slice("group/".length, -"/admins".length);
    if (!admin.has(id)) await endAdminTopic(tx, id, selfUserId);
  }
  const started: string[] = [];
  for (const id of admin) {
    if (await startAdminTopic(tx, id)) started.push(id);
  }
  return started;
}

/**
 * This account (`selfUserId`) is no admin of the group (demoted, left, removed):
 * what it holds of the ban list and of other people's open join requests goes in
 * the caller's transaction (nothing would close a request here any
 * more, and an admin role later would show it stale), the topic's cursor with
 * it, and the engine stops syncing it. Its own request stays. Idempotent: a
 * group this device never held a list of changes nothing and emits nothing.
 */
export async function endAdminTopic(
  tx: Tx,
  conversationId: string,
  selfUserId: string,
): Promise<void> {
  const topic = groupAdminsTopic(conversationId);
  await dropOthersOpenJoinRequests(tx, { conversationId, selfUserId });
  const bans = await tx.execute(`DELETE FROM group_bans WHERE conversation_id = ?`, [
    conversationId,
  ]);
  const cursor = await tx.execute(`DELETE FROM local_sync_state WHERE topic = ?`, [topic]);
  if (bans.rowsAffected > 0) tx.emit(`group_bans_changed:${conversationId}`);
  if (cursor.rowsAffected > 0) tx.emit(GROUP_ADMIN_TOPIC_ENDED, { conversationId, topic });
}

const changed = (tx: Tx, conversationId: string): void =>
  tx.emit(`group_bans_changed:${conversationId}`);

/** An op of the pair still on its way (not yet answered), or answered and not settled. */
const CARRIED = `SELECT 1 AS c FROM outbox
   WHERE op = ? AND (status IN ('PENDING', 'INFLIGHT') OR (status = 'FAILED' AND terminal = 0))
     AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.conversation_id') END = ?
     AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.user_id') END = ?
   LIMIT 1`;

export class GroupBanRepository {
  constructor(private readonly db: DbHandle) {}

  // ── Reads (render path) ────────────────────────────────────────────────

  /** The group's ban list, newest first. */
  async listForGroup(conversationId: string): Promise<GroupBanRow[]> {
    return this.db.getAll<GroupBanRow>(
      `SELECT conversation_id, user_id, banned_by, banned_at, server_seq
         FROM group_bans WHERE conversation_id = ? ORDER BY banned_at DESC, user_id`,
      [conversationId],
    );
  }

  /**
   * The ban list with each person's profile as this device holds it (a stub when it
   * holds none), and the banning admin's (nulls when it holds none of theirs).
   */
  async listPeople(conversationId: string): Promise<BannedPerson[]> {
    return this.db.getAll<BannedPerson>(
      `SELECT b.conversation_id, b.user_id, b.banned_by, b.banned_at, b.server_seq,
              u.display_name, u.username, u.handle_verified_for, u.profile_state,
              u.profile_picture_url, u.avatar_encryption_key,
              bu.display_name AS banned_by_display_name,
              bu.username AS banned_by_username,
              bu.handle_verified_for AS banned_by_handle_verified_for,
              bu.profile_state AS banned_by_profile_state,
              bu.deleted_at AS banned_by_deleted_at
         FROM (
                SELECT conversation_id, user_id, banned_by, banned_at, server_seq FROM group_bans
                 WHERE conversation_id = ?
                UNION ALL
                -- A PRIVATE group's ban list is the admins' own state: no server row.
                SELECT conversation_id, user_id, banned_by, set_at AS banned_at, NULL AS server_seq
                  FROM group_admin_state WHERE conversation_id = ? AND banned = 1
              ) b LEFT JOIN users u ON u.user_id = b.user_id
                  LEFT JOIN users bu ON bu.user_id = b.banned_by
        ORDER BY b.banned_at DESC, b.user_id`,
      [conversationId, conversationId],
    );
  }

  async find(conversationId: string, userId: string, tx?: Tx): Promise<GroupBanRow | null> {
    return (tx ?? this.db).get<GroupBanRow>(
      `SELECT conversation_id, user_id, banned_by, banned_at, server_seq
         FROM group_bans WHERE conversation_id = ? AND user_id = ?`,
      [conversationId, userId],
    );
  }

  // ── This device's own decision ─────────────────────────────────────────

  /**
   * The user banned the person, here and now: the intent, until the server
   * answers. An existing row (the pair already banned) is left as it is.
   */
  async addIntent(row: Omit<GroupBanRow, "server_seq">, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT INTO group_bans (conversation_id, user_id, banned_by, banned_at, server_seq)
       VALUES (?, ?, ?, ?, NULL)
       ON CONFLICT(conversation_id, user_id) DO NOTHING`,
      [row.conversation_id, row.user_id, row.banned_by, row.banned_at],
    );
    changed(tx, row.conversation_id);
  }

  /** The user lifted the ban, here and now. */
  async removeIntent(conversationId: string, userId: string, tx: Tx): Promise<void> {
    await tx.execute(`DELETE FROM group_bans WHERE conversation_id = ? AND user_id = ?`, [
      conversationId,
      userId,
    ]);
    changed(tx, conversationId);
  }

  /**
   * The server refused this device's ban (stale, or no right to make it): the
   * row that stood for it, the one it never answered, goes. What the server
   * holds arrives with its events.
   */
  async dropRefusedIntent(conversationId: string, userId: string, tx: Tx): Promise<void> {
    await tx.execute(
      `DELETE FROM group_bans WHERE conversation_id = ? AND user_id = ? AND server_seq IS NULL`,
      [conversationId, userId],
    );
    changed(tx, conversationId);
  }

  /**
   * The server answered this device's own ban: the seq of the admins' topic it was
   * announced at lands on the row (the answer carries it as `server_seq`). Only on the
   * row that is there, still unanswered — a user who lifted the ban since has none, and an
   * ack must not bring it back; a row an event already stamped is left to it.
   */
  async stampOwn(
    input: { conversationId: string; userId: string; seq: number },
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `UPDATE group_bans SET server_seq = ?
        WHERE conversation_id = ? AND user_id = ? AND server_seq IS NULL`,
      [input.seq, input.conversationId, input.userId],
    );
    changed(tx, input.conversationId);
  }

  /** This device's own ban of the pair is on its way. */
  async carriesBan(conversationId: string, userId: string, tx: Tx): Promise<boolean> {
    return !!(await tx.get<{ c: number }>(CARRIED, [GROUP_BAN_OP, conversationId, userId]));
  }

  /** This device's own unban of the pair is on its way. */
  async carriesUnban(conversationId: string, userId: string, tx: Tx): Promise<boolean> {
    return !!(await tx.get<{ c: number }>(CARRIED, [GROUP_UNBAN_OP, conversationId, userId]));
  }

  // ── The server's copy (live apply, snapshot) ───────────────────────────

  /**
   * The server holds the pair banned (a `group.ban_set` event). Never over this
   * device's own unban still on its way, never over a row the server wrote
   * later, and nothing for a conversation erased from this device.
   */
  async applyBanSet(row: GroupBanRow & { server_seq: number }, tx: Tx): Promise<void> {
    if (await isConversationClosed(tx, row.conversation_id)) return;
    if (await this.carriesUnban(row.conversation_id, row.user_id, tx)) return;
    await tx.execute(
      `INSERT INTO group_bans (conversation_id, user_id, banned_by, banned_at, server_seq)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(conversation_id, user_id) DO UPDATE SET
         banned_by = excluded.banned_by,
         banned_at = excluded.banned_at,
         server_seq = excluded.server_seq
       WHERE group_bans.server_seq IS NULL OR group_bans.server_seq <= excluded.server_seq`,
      [row.conversation_id, row.user_id, row.banned_by, row.banned_at, row.server_seq],
    );
    changed(tx, row.conversation_id);
  }

  /**
   * The server holds the pair unbanned (a `group.ban_lifted` event at `seq`):
   * a row it confirmed at or below that seq goes, and so does one this device
   * made and the server never answered — unless that ban is still on its way.
   */
  async applyBanLifted(
    input: { conversationId: string; userId: string; seq: number },
    tx: Tx,
  ): Promise<void> {
    if (await this.carriesBan(input.conversationId, input.userId, tx)) return;
    await tx.execute(
      `DELETE FROM group_bans
        WHERE conversation_id = ? AND user_id = ?
          AND (server_seq IS NULL OR server_seq <= ?)`,
      [input.conversationId, input.userId, input.seq],
    );
    changed(tx, input.conversationId);
  }

  /**
   * A snapshot states the group's whole list: what the server holds replaces
   * what this device holds — except the pairs this device has a change on its
   * way for, which the server's answer to that change settles.
   */
  async replaceForConversation(
    conversationId: string,
    rows: readonly GroupBanRow[],
    tx: Tx,
  ): Promise<void> {
    const held = await tx.getAll<{ user_id: string }>(
      `SELECT user_id FROM group_bans WHERE conversation_id = ?`,
      [conversationId],
    );
    const stated = new Set(rows.map(r => r.user_id));
    for (const { user_id } of held) {
      if (stated.has(user_id)) continue;
      if (await this.carriesBan(conversationId, user_id, tx)) continue;
      await tx.execute(`DELETE FROM group_bans WHERE conversation_id = ? AND user_id = ?`, [
        conversationId,
        user_id,
      ]);
    }
    for (const row of rows) {
      if (row.server_seq === null) {
        throw new Error(
          `group_bans snapshot: the ban of ${row.user_id} in ${conversationId} carries no server_seq`,
        );
      }
      await this.applyBanSet({ ...row, server_seq: row.server_seq }, tx);
    }
    changed(tx, conversationId);
  }
}
