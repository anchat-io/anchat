/**
 * The device's own facts about PUBLIC GROUP CARDS (`GroupCards`).
 *
 * Two questions, both answered from rows this device already holds, never from
 * the network:
 *
 *   - for each public group this account is in: does it show its card there, and
 *     what did this device last settle for it (`group_cards_out`, migration 0342);
 *   - for an account whose card key is missing: which public groups does this
 *     account share with it, both as current members.
 *
 * "Shows its card" is one rule, written once here (`VISIBLE_SQL`): Ghost Trail
 * off, or this account's own exception for that group — the flag that already
 * puts a Ghost Trail member back in that group's member list — or a message or a
 * reaction of its own there that the server placed and that still stands. A flag
 * that cannot be read is hidden, never visible.
 *
 * The last clause only starts the first write. The server is the judge of
 * whether a hidden member showed itself (it holds every message and reaction;
 * this device may hold only part of the history), and it alone takes a row down.
 */
import type { ReadVia, SqlArg, Tx } from "@/infrastructure/db";

interface DbHandle {
  getFresh: <T>(sql: string, args?: readonly SqlArg[]) => Promise<T | null>;
  getAllFresh: <T>(sql: string, args?: readonly SqlArg[]) => Promise<T[]>;
}

/** The inputs that decide whether a group's card row must be written again. */
export interface GroupCardInputs {
  /** Whether the account shows its card in the group. */
  visible: boolean;
  /** The epoch of the account's profile key on this device. */
  profileEpoch: number;
  /** The newest archive key this device holds for the group; null for none. */
  newestKeyId: string | null;
}

/** One public group this account is a current member of, as the reconcile reads it. */
export interface OwnGroupCardState {
  conversationId: string;
  visible: boolean;
  newestKeyId: string | null;
  /** What was last settled; null when the group was never settled on this device. */
  settled: GroupCardInputs | null;
  /**
   * Hidden there by the setting (Ghost Trail on, no exception): whether its card
   * shows then turns on what it writes there.
   */
  hiddenBySetting: boolean;
}

/**
 * The member row `me` of the account, whose `users` row is `u`, is hidden in the
 * group by the setting: Ghost Trail on and no exception there. MUTATION:
 * `COALESCE(u.ghost_trail_enabled, 0)` — an own row that could not be joined (NULL)
 * reads as visible, and a hidden account publishes.
 */
const HIDDEN_BY_SETTING_SQL = `(COALESCE(u.ghost_trail_enabled, 1) != 0 AND COALESCE(me.ghost_trail_exempt, 0) != 1)`;

/**
 * The account `me.user_id` showed itself in the group `c`: a message of its own the
 * server placed and that is not deleted, or a reaction of its own the server placed
 * and that is not removed, on such a message, in the group or one of its rooms.
 * MUTATION: `server_seq` not required — a card is tried before its message lands,
 * and the server refuses it.
 */
const SHOWED_SQL = `(EXISTS (SELECT 1 FROM messages sm
                   WHERE sm.sender_id = me.user_id AND sm.deleted_at IS NULL
                     AND sm.server_seq IS NOT NULL
                     AND sm.conversation_id IN (SELECT c.conversation_id UNION ALL
                           SELECT sg.conversation_id FROM group_rooms sg
                            WHERE sg.parent_group_id = c.conversation_id))
    OR EXISTS (SELECT 1 FROM message_reactions sr
                 JOIN messages srm ON srm.message_id = sr.message_id
                WHERE sr.user_id = me.user_id AND sr.removed = 0
                  AND sr.client_status = 'SYNCED' AND sr.server_seq IS NOT NULL
                  AND srm.deleted_at IS NULL
                  AND srm.conversation_id IN (SELECT c.conversation_id UNION ALL
                        SELECT sh.conversation_id FROM group_rooms sh
                         WHERE sh.parent_group_id = c.conversation_id)))`;

/** The account shows its card in the group `c`: not hidden by the setting, or it showed itself. */
const VISIBLE_SQL = `(NOT ${HIDDEN_BY_SETTING_SQL} OR ${SHOWED_SQL})`;

/** `me` is a current, accepted member of the public GROUP `c` (never one of its rooms). */
const OWN_PUBLIC_GROUP_SQL = `me.user_id = ?
     AND me.left_at IS NULL
     AND (me.acceptance_status IS NULL OR me.acceptance_status = 'ACCEPTED')
     AND c.conversation_type = 'GROUP'
     AND c.crypto_model = 'archive'
     AND c.deleted_at IS NULL
     AND (c.status IS NULL OR c.status = 'ACTIVE')`;

export class GroupCardRepository {
  constructor(private readonly db: DbHandle) {}

  private all<T>(sql: string, args: readonly SqlArg[], via: ReadVia): Promise<T[]> {
    return via === "fresh" ? this.db.getAllFresh<T>(sql, args) : via.getAll<T>(sql, args);
  }

  private one<T>(sql: string, args: readonly SqlArg[], via: ReadVia): Promise<T | null> {
    return via === "fresh" ? this.db.getFresh<T>(sql, args) : via.get<T>(sql, args);
  }

  /** Every public group the account is a current member of, with what was settled for each. */
  async listOwnGroups(selfUserId: string, via: ReadVia): Promise<OwnGroupCardState[]> {
    const rows = await this.all<{
      conversation_id: string;
      visible: number;
      hidden_by_setting: number;
      newest_key_id: string | null;
      settled: number;
      settled_visible: number | null;
      settled_epoch: number | null;
      settled_key_id: string | null;
    }>(
      `SELECT c.conversation_id AS conversation_id,
              ${VISIBLE_SQL} AS visible,
              ${HIDDEN_BY_SETTING_SQL} AS hidden_by_setting,
              (SELECT k.key_id FROM archive_keys k
                WHERE k.conversation_id = c.conversation_id
                ORDER BY k.created_at DESC, k.key_id DESC LIMIT 1) AS newest_key_id,
              (o.conversation_id IS NOT NULL) AS settled,
              o.visible AS settled_visible,
              o.profile_epoch AS settled_epoch,
              o.newest_key_id AS settled_key_id
         FROM conversation_participants me
         JOIN conversations c ON c.conversation_id = me.conversation_id
         LEFT JOIN users u ON u.user_id = me.user_id
         LEFT JOIN group_cards_out o ON o.conversation_id = c.conversation_id
        WHERE ${OWN_PUBLIC_GROUP_SQL}
        ORDER BY c.conversation_id`,
      [selfUserId],
      via,
    );
    return rows.map(r => ({
      conversationId: r.conversation_id,
      visible: r.visible === 1,
      hiddenBySetting: r.hidden_by_setting === 1,
      newestKeyId: r.newest_key_id,
      settled:
        r.settled === 1
          ? {
              visible: r.settled_visible === 1,
              profileEpoch: r.settled_epoch ?? 0,
              newestKeyId: r.settled_key_id,
            }
          : null,
    }));
  }

  /**
   * One group as a write being sent reads it: null when the account is not a
   * current member of it (or it is not a public group) — nothing is owed there.
   */
  async ownGroup(
    selfUserId: string,
    conversationId: string,
    via: ReadVia,
  ): Promise<{ visible: boolean; hiddenBySetting: boolean; newestKeyId: string | null } | null> {
    const row = await this.one<{
      visible: number;
      hidden_by_setting: number;
      newest_key_id: string | null;
    }>(
      `SELECT ${VISIBLE_SQL} AS visible,
              ${HIDDEN_BY_SETTING_SQL} AS hidden_by_setting,
              (SELECT k.key_id FROM archive_keys k
                WHERE k.conversation_id = c.conversation_id
                ORDER BY k.created_at DESC, k.key_id DESC LIMIT 1) AS newest_key_id
         FROM conversation_participants me
         JOIN conversations c ON c.conversation_id = me.conversation_id
         LEFT JOIN users u ON u.user_id = me.user_id
        WHERE ${OWN_PUBLIC_GROUP_SQL} AND c.conversation_id = ?`,
      [selfUserId, conversationId],
      via,
    );
    return row
      ? {
          visible: row.visible === 1,
          hiddenBySetting: row.hidden_by_setting === 1,
          newestKeyId: row.newest_key_id,
        }
      : null;
  }

  /** Whether the account shows its card in a group it is a current member of. */
  async showsCardIn(selfUserId: string, conversationId: string, via: ReadVia): Promise<boolean> {
    return (await this.ownGroup(selfUserId, conversationId, via))?.visible === true;
  }

  /**
   * The groups themselves and each of their rooms, as a map from conversation to
   * its group: the conversations an own write may land in for those groups.
   */
  async conversationsOfGroups(
    groupIds: readonly string[],
    via: ReadVia,
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>(groupIds.map(id => [id, id]));
    const rows = await this.all<{ conversation_id: string; parent_group_id: string }>(
      `SELECT conversation_id, parent_group_id FROM group_rooms
        WHERE parent_group_id IN (SELECT value FROM json_each(?))`,
      [JSON.stringify(groupIds)],
      via,
    );
    for (const r of rows) out.set(r.conversation_id, r.parent_group_id);
    return out;
  }

  /**
   * Of `conversationIds`, those holding a message of this account's own the server
   * placed and that stands, or its own placed reaction on such a message: the
   * conversations where an own write just showed it. Each conversation is asked
   * by its own key, never the account's whole history.
   */
  async ownPlacedWriteIn(
    selfUserId: string,
    conversationIds: readonly string[],
    via: ReadVia,
  ): Promise<string[]> {
    if (conversationIds.length === 0) return [];
    const rows = await this.all<{ conversation_id: string }>(
      `SELECT x.value AS conversation_id FROM json_each(?) x
        WHERE EXISTS (SELECT 1 FROM messages m
                       WHERE m.conversation_id = x.value AND m.sender_id = ?
                         AND m.deleted_at IS NULL AND m.server_seq IS NOT NULL)
           OR EXISTS (SELECT 1 FROM message_reactions r
                        JOIN messages rm ON rm.message_id = r.message_id
                       WHERE r.user_id = ? AND r.removed = 0
                         AND r.client_status = 'SYNCED' AND r.server_seq IS NOT NULL
                         AND rm.conversation_id = x.value AND rm.deleted_at IS NULL)`,
      [JSON.stringify(conversationIds), selfUserId, selfUserId],
      via,
    );
    return rows.map(r => r.conversation_id);
  }

  /** Record what was settled for a group, replacing what was settled before. */
  async settle(conversationId: string, inputs: GroupCardInputs, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT INTO group_cards_out (conversation_id, visible, profile_epoch, newest_key_id)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(conversation_id) DO UPDATE SET
         visible = excluded.visible,
         profile_epoch = excluded.profile_epoch,
         newest_key_id = excluded.newest_key_id`,
      [conversationId, inputs.visible ? 1 : 0, inputs.profileEpoch, inputs.newestKeyId],
    );
  }

  /** The account is no longer a member there: nothing is settled, so a return starts again. */
  async forget(conversationId: string, tx: Tx): Promise<void> {
    await tx.execute(`DELETE FROM group_cards_out WHERE conversation_id = ?`, [conversationId]);
  }

  /**
   * The public groups this account shares with each of `ownerUserIds`, both as
   * current, accepted members: where that account's card for the group can be
   * read. Rooms are never named — a card belongs to the group.
   */
  async sharedGroupsOf(
    selfUserId: string,
    ownerUserIds: readonly string[],
    via: ReadVia,
  ): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    if (ownerUserIds.length === 0) return out;
    const rows = await this.all<{ user_id: string; conversation_id: string }>(
      `SELECT them.user_id AS user_id, c.conversation_id AS conversation_id
         FROM conversation_participants me
         JOIN conversations c ON c.conversation_id = me.conversation_id
         JOIN conversation_participants them
           ON them.conversation_id = me.conversation_id AND them.user_id != me.user_id
        WHERE ${OWN_PUBLIC_GROUP_SQL}
          AND them.left_at IS NULL
          AND (them.acceptance_status IS NULL OR them.acceptance_status = 'ACCEPTED')
          AND them.user_id IN (SELECT value FROM json_each(?))
        ORDER BY c.conversation_id`,
      [selfUserId, JSON.stringify(ownerUserIds)],
      via,
    );
    for (const r of rows) {
      const list = out.get(r.user_id);
      if (list) list.push(r.conversation_id);
      else out.set(r.user_id, [r.conversation_id]);
    }
    return out;
  }
}
