import { acceptedMemberOfSql } from "./acceptedMember";

/**
 * The join requests waiting on ME: groups where I am an OWNER or ADMIN of an
 * ACCEPTED membership and someone else's request is PENDING. Binds one value,
 * my user id.
 *
 * My own role counts only on an accepted row: an owner an admin
 * removed, who asked to come back, holds a PENDING row that still says OWNER —
 * the server's IsAdmin refuses it every right, and so does this inbox, or they
 * would read other people's requests (and their own) before being let in.
 */
export const INCOMING_JOIN_REQUESTS_SQL = `SELECT c.conversation_id, c.name, c.avatar_url, c.slug,
                  rp.user_id AS requester_user_id,
                  u.username AS requester_username,
                  u.display_name AS requester_display_name,
                  u.handle_verified_for AS requester_handle_verified_for,
                  u.profile_state AS requester_profile_state,
                  u.profile_picture_url AS requester_avatar_url,
                  u.avatar_encryption_key AS requester_avatar_encryption_key,
                  rp.joined_at AS requested_at,
                  -- Which ask it is: the row is written afresh on every ask.
                  rp.server_seq AS row_seq
           FROM conversations c
           JOIN conversation_participants me
             ON me.conversation_id = c.conversation_id AND me.user_id = ?
            AND me.role IN ('OWNER','ADMIN') AND me.left_at IS NULL
            AND ${acceptedMemberOfSql("me")}
           JOIN conversation_participants rp
             ON rp.conversation_id = c.conversation_id
            AND rp.acceptance_status = 'PENDING'
            AND rp.requested_by = rp.user_id
            -- A declined/withdrawn request has left_at set (join-request-reject /
            -- participant-remove). markLeftLocal sets left_at but NOT
            -- acceptance_status, so without this filter a declined request
            -- lingers as a PHANTOM in the owner's inbox. A genuine re-request
            -- clears left_at (server UPSERT → higher-seq delta), so it reappears.
            AND rp.left_at IS NULL
           LEFT JOIN users u ON u.user_id = rp.user_id
           WHERE c.deleted_at IS NULL`;
