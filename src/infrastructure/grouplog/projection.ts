/**
 * A private group's projection from its log head: `conversations`, `conversation_participants` and `group_rooms` are a
 * SNAPSHOT of the head link, written here and called only by `GroupLogApplier`, in the
 * transaction that applied the entries (`tests/specs/group-projection-writers.test.ts`).
 *
 * Beside the head's snapshot, the projection lays what the head's ROOMS need as conversations
 * (`projectRooms`: a room's row and a member row per ACCEPTED member, the group's roster
 * mirrored), and erases what the log took away (`eraseForLog`: a room the head no longer
 * lists, the whole group when this account left, was removed, or the group was deleted). A
 * private group is its log: nothing else writes these rows for it.
 */

import type { Tx } from "@/infrastructure/db";
import type { GroupSeenBody } from "@/data/crypto/v2/accountRecord";
import type { GroupMemberV4, GroupStateLinkV4Fields } from "@/data/crypto/v2/groupStateV4";
import { isUserPurged } from "@/data/repositories/purgedUsers";
import {
  PARTICIPANT_ROWS_PROJECTED,
  emitRoomsChanged,
  layConversationSeen,
} from "@/data/repositories/ParticipantRoomRepositories";
import { ensureParticipantUser } from "@/data/repositories/userStub";
import { armConversationWipe } from "@/data/repositories/conversationWipes";
import { forgetEndedInvitationKeys } from "@/data/repositories/RequestsSeenRepository";
import { logger } from "@/infrastructure/logger";
import { generateUUID } from "@/shared/uuid";

export interface ProjectionFacts {
  addedUserIds: string[];
  removedUserIds: string[];
}

/**
 * When the members who left in the page did, as the applier dated them (`GroupLogDeparture.atMs`:
 * the link that took each out, never later than this device applied it), and this device's clock
 * for a member absent with no departure recorded (a restate read as a whole).
 */
export interface DepartureTimes {
  atMs: ReadonlyMap<string, number>;
  /**
   * The members who left as ACCEPTED members in the page, with the role they held. One this
   * device never projected (it joined and left inside the page: a device that reads the log from
   * genesis in one go) is laid as a former member, so its time of leaving is known here.
   */
  formerMembers: ReadonlyMap<string, GroupMemberV4["role"]>;
  nowMs: number;
  /**
   * The page anchored after this device missed a departure it could not read: since when it
   * was missed. A member absent with no departure recorded left no later than this.
   */
  missedSinceMs: number | null;
}

export async function projectPrivateGroupHead(
  conv: string,
  head: GroupStateLinkV4Fields,
  oldHead: GroupStateLinkV4Fields | null,
  self: string,
  tx: Tx,
  left: DepartureTimes,
): Promise<ProjectionFacts> {
  const owner = head.members.find(m => m.role === "OWNER");
  const s = head.settings;
  const deleted = head.kind === "delete";
  await tx.execute(
    `INSERT INTO conversations
       (conversation_id, conversation_type, name, description, avatar_url, avatar_encryption_key,
        created_by, created_at, updated_at, settings, is_public, screenshot_block_enabled,
        status, deleted_at, client_status, member_list_hidden, background_id, crypto_model,
        seq_domain)
     VALUES (?, 'GROUP', ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 'SYNCED', ?, ?, 'sender-keys', 'author')
     ON CONFLICT(conversation_id) DO UPDATE SET
       name = excluded.name,
       description = excluded.description,
       avatar_url = excluded.avatar_url,
       avatar_encryption_key = excluded.avatar_encryption_key,
       created_by = excluded.created_by,
       updated_at = excluded.updated_at,
       settings = excluded.settings,
       screenshot_block_enabled = excluded.screenshot_block_enabled,
       status = excluded.status,
       deleted_at = excluded.deleted_at,
       member_list_hidden = excluded.member_list_hidden,
       background_id = excluded.background_id`,
    [
      conv,
      s.name,
      s.description === "" ? null : s.description,
      s.avatar?.cid ?? null,
      s.avatar?.key ? s.avatar.key : null,
      owner?.userId ?? head.authorUserId,
      // A new row's birth is the first head this device projects; an existing row keeps its own.
      head.createdAt,
      head.createdAt,
      s.settingsJson === "" ? null : s.settingsJson,
      s.screenshotBlock ? 1 : 0,
      deleted ? "DELETED" : "ACTIVE",
      deleted ? head.createdAt : null,
      s.memberListHidden ? 1 : 0,
      s.backgroundId === "" ? null : s.backgroundId,
    ],
  );

  const before = new Set((oldHead?.members ?? []).map(m => m.userId));
  const selfRow = await tx.get<{ c: number }>(
    `SELECT 1 AS c FROM conversation_participants WHERE conversation_id = ? AND user_id = ?`,
    [conv, self],
  );
  for (const m of head.members) {
    // A vanished account is tombstoned: a head that still lists it never lays its row back.
    if (await isUserPurged(tx, m.userId)) continue;
    await upsertMember(conv, m, head, before.has(m.userId), tx);
  }
  const ids = head.members.map(m => m.userId);
  const marks = ids.map(() => "?").join(", ");
  // An invitation that ended is no former member: its row goes. An ACCEPTED member who
  // left or was removed keeps a row marked `left_at`.
  const absent = await tx.getAll<{ user_id: string; acceptance_status: string }>(
    `SELECT user_id, acceptance_status FROM conversation_participants
      WHERE conversation_id = ? AND left_at IS NULL AND user_id NOT IN (${marks})`,
    [conv, ...ids],
  );
  for (const a of absent) {
    if (a.acceptance_status !== "ACCEPTED") {
      await tx.execute(
        `DELETE FROM conversation_participants WHERE conversation_id = ? AND user_id = ?`,
        [conv, a.user_id],
      );
    } else {
      // `left_at` is what a departed sender's in-flight window is judged from: the departure's
      // own time, never the head's author-chosen `createdAt`.
      const headMs = Date.parse(head.createdAt);
      const unrecorded = Math.min(
        Number.isFinite(headMs) ? headMs : left.nowMs,
        left.nowMs,
        left.missedSinceMs ?? left.nowMs,
      );
      const atMs = left.atMs.get(a.user_id) ?? unrecorded;
      await tx.execute(
        `UPDATE conversation_participants SET left_at = ? WHERE conversation_id = ? AND user_id = ?`,
        [new Date(atMs).toISOString(), conv, a.user_id],
      );
    }
  }
  // A member who joined and left inside what this page applied was never projected: it has no
  // row, and its messages sent while it was a member (still in this device's backlog) would be
  // judged as a stranger's (`removedAtMs` null: `GROUP_SENDER_NOT_MEMBER`). Laid as a former
  // member, dated by its departure.
  // MUTATION: not laid — the departed member's earlier messages are refused on a device that
  //   read the log after it left.
  for (const [userId, role] of left.formerMembers) {
    if (ids.includes(userId) || (await isUserPurged(tx, userId))) continue;
    const atMs = left.atMs.get(userId);
    if (atMs === undefined) continue;
    const at = new Date(atMs).toISOString();
    await ensureParticipantUser(tx, userId, at);
    await tx.execute(
      `INSERT INTO conversation_participants
         (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, left_at,
          invited_by, joined_at_seq, notifications_enabled)
       VALUES (?, ?, ?, ?, 'ACCEPTED', ?, ?, NULL, 0, 1)
       ON CONFLICT(conversation_id, user_id) DO NOTHING`,
      [generateUUID(), conv, userId, role, at, at],
    );
  }
  // This account's invitation answered or ended by this head (an accept, a decline, a cancel, a
  // removal, the group deleted): its keys leave the seen and dismissed sets here.
  // MUTATION: not called — a second invitation to the group finds nothing in the way, but the
  // sets keep every ended invitation's key until the next replace.
  await forgetEndedInvitationKeys(tx, conv, self);
  const nowIds = new Set(ids);
  const facts: ProjectionFacts = {
    addedUserIds: ids.filter(id => !before.has(id)),
    removedUserIds: [...before].filter(id => !nowIds.has(id)),
  };

  // The account's own row, landed now: a `group-seen` record laid before it existed is laid on it.
  if (!selfRow && nowIds.has(self)) {
    const rec = await tx.get<{ body: string }>(
      `SELECT body FROM account_records_local WHERE kind = 'group-seen' AND key = ? AND deleted = 0`,
      [conv],
    );
    if (rec) await layConversationSeen(tx, self, conv, JSON.parse(rec.body) as GroupSeenBody);
  }

  // The rooms as this device drew them before the head: a head that adds, removes, renames,
  // reorders or re-describes a room says so as every other room writer does, so the group's
  // room strip and the notification directory read them again.
  const roomsBefore = await tx.getAll<RoomShape>(
    `SELECT room_id, name, description, emoji, is_default, sort_order
       FROM group_rooms WHERE parent_group_id = ?`,
    [conv],
  );
  const roomIds = head.rooms.map(r => r.roomId);
  const notIn = roomIds.length ? `AND room_id NOT IN (${roomIds.map(() => "?").join(", ")})` : "";
  await tx.execute(`DELETE FROM group_rooms WHERE parent_group_id = ? ${notIn}`, [
    conv,
    ...roomIds,
  ]);
  for (const r of head.rooms) {
    await tx.execute(
      `INSERT INTO group_rooms
         (room_id, conversation_id, parent_group_id, name, description, emoji, is_default,
          sort_order, created_by, created_at, client_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SYNCED')
       ON CONFLICT(room_id) DO UPDATE SET
         name = excluded.name,
         description = excluded.description,
         emoji = excluded.emoji,
         is_default = excluded.is_default,
         sort_order = excluded.sort_order`,
      [
        r.roomId,
        r.conversationId,
        conv,
        r.name,
        r.description === "" ? null : r.description,
        r.emoji === "" ? null : r.emoji,
        r.isDefault ? 1 : 0,
        r.sortOrder,
        head.authorUserId,
        head.createdAt,
      ],
    );
  }

  // MUTATION: not told — a room another member made appears only when something else reloads.
  if (!sameRooms(roomsBefore, head.rooms)) emitRoomsChanged(tx, conv);
  tx.emit(`participants_changed:${conv}`);
  tx.emit(PARTICIPANT_ROWS_PROJECTED, { conversationId: conv });
  tx.emit(`conversations_changed`, { conversationId: conv });
  tx.emit(`conversation_meta_changed:${conv}`);
  return facts;
}

/** A room as `group_rooms` holds what the head says of it. */
interface RoomShape {
  room_id: string;
  name: string;
  description: string | null;
  emoji: string | null;
  is_default: number;
  sort_order: number;
}

/** Whether the rows drawn before are the head's rooms, field for field as they are written. */
function sameRooms(before: RoomShape[], rooms: GroupStateLinkV4Fields["rooms"]): boolean {
  if (before.length !== rooms.length) return false;
  const held = new Map(before.map(r => [r.room_id, r]));
  return rooms.every(r => {
    const b = held.get(r.roomId);
    return (
      b !== undefined &&
      b.name === r.name &&
      b.description === (r.description === "" ? null : r.description) &&
      b.emoji === (r.emoji === "" ? null : r.emoji) &&
      b.is_default === (r.isDefault ? 1 : 0) &&
      b.sort_order === r.sortOrder
    );
  });
}

async function upsertMember(
  conv: string,
  m: GroupMemberV4,
  head: GroupStateLinkV4Fields,
  wasMember: boolean,
  tx: Tx,
): Promise<void> {
  const accepted = m.status === "ACCEPTED";
  // The stub every writer of a participant row owes (userStub.ts): without a `users` row the
  // member is drawn as nothing (a bubble with no name, a list without the row) and the state of
  // their missing profile has nowhere to land. The stub draws the named placeholder.
  // MUTATION: not made — a member whose profile has not arrived has no name in the bubble.
  await ensureParticipantUser(tx, m.userId, head.createdAt);
  await tx.execute(
    `INSERT INTO conversation_participants
       (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, left_at,
        invited_by, joined_at_seq, notifications_enabled)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, 1)
     ON CONFLICT(conversation_id, user_id) DO UPDATE SET
       role = excluded.role,
       acceptance_status = excluded.acceptance_status,
       left_at = NULL,
       joined_at_seq = excluded.joined_at_seq,
       joined_at = CASE
         WHEN conversation_participants.acceptance_status != 'ACCEPTED'
              AND excluded.acceptance_status = 'ACCEPTED' THEN excluded.joined_at
         ELSE conversation_participants.joined_at END,
       invited_by = COALESCE(conversation_participants.invited_by, excluded.invited_by)`,
    [
      generateUUID(),
      conv,
      m.userId,
      m.role,
      accepted ? "ACCEPTED" : "PENDING",
      head.createdAt,
      !wasMember && m.role !== "OWNER" ? head.authorUserId : null,
      m.joinedAtSeq,
    ],
  );
}

/**
 * A room of a private group is a conversation of its own (its own sender chain and message
 * ranges), but it exists only as an entry of the group's head. Its row and a member row
 * for each ACCEPTED member of the head are laid here: a room's members are the group's,
 * mirrored by construction. Idempotent: a row that exists keeps its read cursor; a member who
 * left the group is closed in every room (`left_at`), one who came back is opened again at the
 * new floor. Nothing is laid on a device whose account is not ACCEPTED at the head.
 */
export async function projectRooms(
  head: GroupStateLinkV4Fields,
  self: string,
  tx: Tx,
): Promise<void> {
  if (head.kind === "delete") return;
  const accepted = head.members.filter(m => m.status === "ACCEPTED");
  if (!accepted.some(m => m.userId === self)) return;
  const at = head.createdAt;
  for (const room of head.rooms) {
    await tx.execute(
      `INSERT INTO conversations
         (conversation_id, conversation_type, name, description, created_by, created_at, updated_at,
          is_public, status, client_status, crypto_model, seq_domain)
       VALUES (?, 'CHANNEL', ?, ?, ?, ?, ?, 0, 'ACTIVE', 'SYNCED', 'sender-keys', 'author')
       ON CONFLICT(conversation_id) DO UPDATE SET
         name = excluded.name, description = excluded.description, updated_at = excluded.updated_at`,
      [
        room.conversationId,
        room.name,
        room.description === "" ? null : room.description,
        head.authorUserId,
        at,
        at,
      ],
    );
    const staying = accepted.map(m => m.userId);
    const marks = staying.map(() => "?").join(", ");
    // MUTATION: the `left_at` mark dropped — a member who left the group stays in its rooms.
    const gone = await tx.execute(
      `UPDATE conversation_participants SET left_at = ?
        WHERE conversation_id = ? AND left_at IS NULL AND user_id NOT IN (${marks})`,
      [at, room.conversationId, ...staying],
    );
    let changed = gone.rowsAffected > 0;
    for (const m of accepted) {
      const held = await tx.get<{ left_at: string | null; joined_at_seq: number | null }>(
        `SELECT left_at, joined_at_seq FROM conversation_participants
          WHERE conversation_id = ? AND user_id = ?`,
        [room.conversationId, m.userId],
      );
      if (held && held.left_at === null && held.joined_at_seq === m.joinedAtSeq) continue;
      // A room row records that the member is in the room and carries no right.
      // MUTATION: `joinedAtSeq` not carried — a newcomer reads the room with no floor.
      await tx.execute(
        `INSERT INTO conversation_participants
           (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, left_at,
            joined_at_seq)
         VALUES (?, ?, ?, 'MEMBER', 'ACCEPTED', ?, NULL, ?)
         ON CONFLICT(conversation_id, user_id) DO UPDATE SET
           acceptance_status = 'ACCEPTED',
           joined_at = CASE WHEN conversation_participants.left_at IS NOT NULL
                            THEN excluded.joined_at ELSE conversation_participants.joined_at END,
           left_at = NULL,
           joined_at_seq = excluded.joined_at_seq`,
        [`${room.conversationId}:${m.userId}`, room.conversationId, m.userId, at, m.joinedAtSeq],
      );
      changed = true;
    }
    if (changed) {
      tx.emit(`participants_changed:${room.conversationId}`);
      tx.emit(PARTICIPANT_ROWS_PROJECTED, { conversationId: room.conversationId });
    }
  }
}

/**
 * What the log took away from this device, erased in the page's transaction: a room the head
 * no longer lists (`room_deleted`), and the whole group and its rooms when this account left or
 * was removed (`removed`) or the group was deleted (`deleted`). The erase follows the RECEIPT:
 * an own leave is erased when its entry is applied, never at the tap. Idempotent
 * (the wipe record keys on the membership's seq).
 */
export async function eraseForLog(
  conv: string,
  head: GroupStateLinkV4Fields,
  oldHead: GroupStateLinkV4Fields | null,
  self: string,
  end: "removed" | "deleted" | null,
  tx: Tx,
): Promise<void> {
  const kept = new Set(head.rooms.map(r => r.conversationId));
  const goneRooms = (oldHead?.rooms ?? []).map(r => r.conversationId).filter(id => !kept.has(id));
  if (end) {
    // MUTATION: only the group armed — its rooms stay on the phone of a member who left.
    for (const id of [conv, ...head.rooms.map(r => r.conversationId), ...goneRooms]) {
      await armConversationWipe(tx, {
        conversationId: id,
        userId: self,
        reason: end,
        markSelfLeft: true,
      });
    }
    logger.info("glog.group_erased", { conversation_id: conv, reason: end });
    return;
  }
  // MUTATION: the arming dropped — a deleted room stays on every other member's phone.
  for (const id of goneRooms) {
    await armConversationWipe(tx, {
      conversationId: id,
      userId: self,
      reason: "room_deleted",
      markSelfLeft: true,
    });
    logger.info("group.room_removed", { roomConversationId: id });
  }
}

/**
 * An admin's ban list, as the admin layer of the generation in force carries it: the
 * rows the ban screen reads (`group_admin_state`), replaced whole; none on a device that is no
 * admin (the layer dropped).
 */
export async function projectBans(
  conv: string,
  bans: ReadonlyArray<{ userId: string; bannedBy: string; setAtMs: number }> | null,
  tx: Tx,
): Promise<void> {
  await tx.execute(`DELETE FROM group_admin_state WHERE conversation_id = ?`, [conv]);
  for (const b of bans ?? []) {
    await tx.execute(
      `INSERT INTO group_admin_state (conversation_id, user_id, banned, banned_by, set_at)
       VALUES (?, ?, 1, ?, ?)`,
      [conv, b.userId, b.bannedBy, b.setAtMs],
    );
  }
  tx.emit(`group_bans_changed:${conv}`);
}

/**
 * The accounts this device's projection of the admin layer bans in a group (`projectBans`, the
 * one writer). Only an admin's device holds the layer, so on any other device this is empty by
 * construction: the rules' ban check is the AUTHOR'S own, never a judgement the other readers
 * of a link could repeat.
 */
export async function bannedUsersOf(tx: Tx, conv: string): Promise<Set<string>> {
  const rows = await tx.getAll<{ user_id: string }>(
    `SELECT user_id FROM group_admin_state WHERE conversation_id = ? AND banned = 1`,
    [conv],
  );
  return new Set(rows.map(r => r.user_id));
}
