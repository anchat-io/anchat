/**
 * The `EXISTS` body that says a private group's invitation was answered on this device
 * (Leave): its `accept` or `decline` is queued on the group's log and its outbox row not
 * settled (the same reading as `groupLeaving.ts`). Correlated on `c.conversation_id`. A
 * refused answer drops its overlay (`GroupLogWriter`) and the card comes back.
 */
export const ANSWERED_PRIVATE_INVITATION_SQL = `SELECT 1
       FROM group_log_overlay o
       JOIN outbox ob ON ob.outbox_id = o.outbox_id
      WHERE o.conversation_id = c.conversation_id
        AND json_extract(o.intent, '$.kind') IN ('accept', 'decline')
        AND (ob.status IN ('PENDING', 'INFLIGHT') OR (ob.status = 'FAILED' AND ob.terminal = 0))`;

/**
 * The group invitations waiting on ME (the Requests screen's group cards): groups where my row
 * is PENDING, not left, and someone invited me. Binds one value, my user id.
 *
 * - `invited_by IS NOT NULL` = a genuine INVITATION. A self-service join request inserts the
 *   SAME PENDING row with `invited_by` NULL and `requested_by` = self; that belongs to the
 *   owner's inbox (`INCOMING_JOIN_REQUESTS_SQL`), not here.
 * - The inviter is LEFT JOINed so the card shows "Invited by <name>" when the inviter's profile
 *   is local (always for a friend), and still shows the invitation when it is not.
 * - A PRIVATE group's invitation answered on this device (its `accept` or `decline` queued on
 *   the group's log, not yet settled) is no request any more: the tap wrote the change locally,
 *   so the card goes at once and a second tap has nothing to press (the card
 *   stayed until the accept landed). A refused answer loses its change and the card comes back.
 *   MUTATION: the `NOT EXISTS` clause dropped — the card stays after Accept.
 * - Which invitation it is: `crypto_model`, `row_seq` (my row's `server_seq`, a
 *   public group's mark) and `invite_rev` (the rev of the entry that invited me, a private
 *   group's mark), read by `invitationMarkOf` (`@/shared/requestKeys`), which says why each.
 */
export const GROUP_INVITATIONS_SQL = `SELECT c.conversation_id, c.name, c.avatar_url, c.description,
                  p.invited_by AS requested_by,
                  u.username AS inviter_username,
                  u.display_name AS inviter_display_name,
                  u.handle_verified_for AS inviter_handle_verified_for,
                  u.profile_state AS inviter_profile_state,
                  p.joined_at AS requested_at,
                  c.crypto_model,
                  p.server_seq AS row_seq,
                  (SELECT gp.invite_rev FROM group_log_peers gp
                    WHERE gp.conversation_id = c.conversation_id
                      AND gp.account_id = p.user_id) AS invite_rev
           FROM conversations c
           JOIN conversation_participants p
             ON p.conversation_id = c.conversation_id
            AND p.user_id = ?
            AND p.acceptance_status = 'PENDING'
            AND p.left_at IS NULL
            AND p.invited_by IS NOT NULL
           LEFT JOIN users u ON u.user_id = p.invited_by
           WHERE c.conversation_type = 'GROUP' AND c.deleted_at IS NULL
             AND NOT EXISTS (${ANSWERED_PRIVATE_INVITATION_SQL})`;
