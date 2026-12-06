/**
 * What the notification directory is built from: the conversations
 * the account is in, the rooms of its groups, and the people it shares a
 * conversation with, read in one pass.
 *
 * A conversation is the account's while its own participant row is current
 * (`left_at IS NULL`), whatever its acceptance status: a message request and a
 * group invitation are pushed before they are accepted, and are named from here.
 * Read on the WRITE connection (`getAllFresh`): the writer runs on the emit of the
 * write that changed a name, and the read connection lags.
 */

import type {
  DirectoryConversationRow,
  DirectoryMuteRow,
  DirectoryPendingRow,
  DirectoryRoomRow,
  DirectorySnapshot,
  DirectoryUserRow,
} from "@/infrastructure/notify/notificationDirectory";

interface DbHandle {
  getAllFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

const CONVERSATIONS_SQL = `
  SELECT c.conversation_id AS conversation_id,
         c.conversation_type AS conversation_type,
         c.name AS name,
         (SELECT them.user_id FROM conversation_participants them
           WHERE them.conversation_id = c.conversation_id AND them.user_id != me.user_id
           LIMIT 1) AS peer_user_id
    FROM conversations c
    JOIN conversation_participants me
      ON me.conversation_id = c.conversation_id AND me.user_id = ? AND me.left_at IS NULL
   WHERE c.deleted_at IS NULL
     AND c.conversation_type IN ('DIRECT', 'GROUP')`;

const ROOMS_SQL = `
  SELECT gr.conversation_id AS room_conversation_id,
         gr.parent_group_id AS parent_group_id,
         gr.name AS name
    FROM group_rooms gr
    JOIN conversation_participants me
      ON me.conversation_id = gr.parent_group_id AND me.user_id = ? AND me.left_at IS NULL
    JOIN conversations g ON g.conversation_id = gr.parent_group_id AND g.deleted_at IS NULL`;

const USERS_SQL = `
  SELECT u.user_id AS user_id, u.display_name AS display_name, u.username AS username,
         u.handle_verified_for AS handle_verified_for, u.profile_state AS profile_state,
         u.deleted_at AS deleted_at
    FROM users u
   WHERE u.user_id IN (
     SELECT them.user_id FROM conversation_participants them
       JOIN conversation_participants me
         ON me.conversation_id = them.conversation_id AND me.user_id = ? AND me.left_at IS NULL)`;

// Who is waiting to be let in, or to accept: the participants of the account's
// conversations whose row is not an accepted membership (a join request names its
// participant id, `join_request` wake).
const PENDING_SQL = `
  SELECT them.participant_id AS participant_id, them.user_id AS user_id
    FROM conversation_participants them
    JOIN conversation_participants me
      ON me.conversation_id = them.conversation_id AND me.user_id = ? AND me.left_at IS NULL
   WHERE them.user_id != me.user_id AND them.left_at IS NULL
     AND them.acceptance_status IS NOT NULL AND them.acceptance_status != 'ACCEPTED'`;

// The account's own mutes (`mute` records laid into this table, recordProjections.ts):
// `muted_until` NULL is for ever. Expired rows are read too, the composer compares
// the instant to its clock at the wake.
const MUTES_SQL = `
  SELECT conversation_id AS conversation_id, muted_until AS muted_until
    FROM conversation_mutes
   WHERE user_id = ?`;

export class NotificationDirectoryRepository {
  constructor(private readonly db: DbHandle) {}

  async readSnapshot(userId: string): Promise<DirectorySnapshot> {
    const [conversations, rooms, users, pending, mutes] = await Promise.all([
      this.db.getAllFresh<DirectoryConversationRow>(CONVERSATIONS_SQL, [userId]),
      this.db.getAllFresh<DirectoryRoomRow>(ROOMS_SQL, [userId]),
      this.db.getAllFresh<DirectoryUserRow>(USERS_SQL, [userId]),
      this.db.getAllFresh<DirectoryPendingRow>(PENDING_SQL, [userId]),
      this.db.getAllFresh<DirectoryMuteRow>(MUTES_SQL, [userId]),
    ]);
    return { nowMs: Date.now(), conversations, rooms, users, pending, mutes };
  }
}
