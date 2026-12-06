import { OPEN_JOIN_REQUEST_SQL } from "@/data/repositories/ParticipantRoomRepositories";

/**
 * The join requests THIS account made and nobody has answered yet: the Requests
 * screen's Sent rows for public groups. Binds one value, my user id.
 *
 * It reads the one row the public groups list reads for the same group (my own
 * participant row, `useJoinRequest.checkExistingMembership`), under the predicate of
 * an open join request (`OPEN_JOIN_REQUEST_SQL`: PENDING, `requested_by` = the
 * requester, not left) — the conditions the admins' inbox applies to the
 * requester's row. So a request this account made is listed here
 * exactly while the public groups list offers "Cancel request" for it and an admin
 * can see it:
 *  - approved: the row goes ACCEPTED;
 *  - rejected: the row goes DECLINED (and left);
 *  - withdrawn: the row is marked left.
 * An invitation is not a request this account made (`requested_by` is not the
 * invitee), and other people's requests are never this account's row.
 *
 * The avatar is the public one first, as the public groups list draws it.
 */
export const OWN_JOIN_REQUESTS_SQL = `SELECT c.conversation_id, c.name,
                  COALESCE(NULLIF(c.public_avatar_cid, ''), c.avatar_url) AS avatar_url,
                  mine.joined_at AS requested_at
           FROM (SELECT conversation_id, joined_at
                   FROM conversation_participants
                  WHERE user_id = ? AND ${OPEN_JOIN_REQUEST_SQL}) mine
           JOIN conversations c ON c.conversation_id = mine.conversation_id
           WHERE c.conversation_type = 'GROUP' AND c.deleted_at IS NULL
           ORDER BY mine.joined_at DESC`;
