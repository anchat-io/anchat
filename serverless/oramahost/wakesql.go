package oramahost

// AN EVENT CARRIES THE ROWS AS ITS COMMIT WROTE THEM.
//
// The payloads below are the ones the Build*Wake readers produce, as SQL
// expressions over a table alias, so a commit builds an event's payload from
// the very rows it writes. A payload read back after the commit carried
// another commit's state at this one's seq; one read before it carried what
// this commit overwrote. Neither can happen here.
//
// Each expression matches its reader key for key, a column a reader decodes
// into a non-pointer field read as that field's zero value when NULL
// (wakesql_test.go holds the key sets equal). None takes an argument. A
// payload nested in another crosses a subquery as text, so it is wrapped in
// json() where it is placed.

// col is one key of a payload: the column as it stands. colOr: the column, or
// `zero` where it is NULL. Each ends in ", " for the next.
func col(alias, column string) string { return `'` + column + `', ` + alias + `.` + column + `, ` }
func colOr(alias, column, zero string) string {
	return `'` + column + `', COALESCE(` + alias + `.` + column + `, ` + zero + `), `
}

// nowKey closes a payload: the server's time, as every reader stamps it.
const nowKey = `'server_timestamp', (unixepoch('now') * 1000))`

// ConversationJSON is BuildConversationWake's row, over `conversations` as `c`.
func ConversationJSON(c string) string {
	return `json_object(` +
		col(c, "conversation_id") +
		colOr(c, "conversation_type", "''") +
		col(c, "name") +
		col(c, "description") +
		col(c, "avatar_url") +
		col(c, "avatar_encryption_key") +
		col(c, "public_avatar_cid") +
		col(c, "public_description") +
		colOr(c, "created_by", "''") +
		col(c, "max_participants") +
		colOr(c, "created_at", "''") +
		colOr(c, "updated_at", "''") +
		col(c, "last_message_at") +
		col(c, "deleted_at") +
		colOr(c, "encryption_version", "0") +
		col(c, "settings") +
		colOr(c, "is_public", "0") +
		col(c, "slug") +
		colOr(c, "join_allowed_tiers", "''") +
		colOr(c, "screenshot_block_enabled", "0") +
		colOr(c, "member_list_hidden", "0") +
		col(c, "background_id") +
		colOr(c, "status", "''") +
		colOr(c, "last_seq", "0") +
		colOr(c, "crypto_model", "''") +
		nowKey
}

// A MEMBER'S ROW SERVED TO ANYONE ELSE IS AN EXPLICIT LIST.
//
// It used to be the whole row minus what somebody remembered to redact: the
// read side cleared a Ghost Trail member's cursor, and every other column went
// out as stored. So the mention and reaction seen watermarks — a member's own
// read positions, and sometimes the minute they looked — and the member's mute
// reached every member of a public group, and a column added to the table was
// public by default. Now a key is served only if it is named here: the
// membership, and the PUBLISHED read cursor (migration 0346), which the commit
// that wrote it already decided peers may see. Nothing is redacted at read
// time, so a later change of the flag re-labels nothing.
//
// The own-only values — the own cursor and the seen watermarks — reach the
// member's own devices from the member's own feed (`receipt.cursor.advanced`,
// `participant.seen-cursor.advanced`) and on the member's own row of a
// backfill (ParticipantColumnsFor). The participant row's
// `notifications_enabled` is served to nobody: no function writes it (a mute
// is a sealed account record) and no device reads it from the server.

// ParticipantJSON is a member's row as every participant payload carries it,
// over `conversation_participants` as `p`: the membership and the published
// read cursor, under the cursor's own key names.
//
// It carries `ghost_trail_exempt`: the flag the viewer-side member list and
// mention picker read. Until then it reached a device only as its own event on
// the conversation topic, so a member admitted after the grant, a new device
// and a re-login — every device that learns the row from a snapshot instead —
// kept hiding an excepted member for good. Nothing new is told: that event
// already goes to every member of the conversation.
func ParticipantJSON(p string) string {
	return `json_object(` +
		col(p, "conversation_id") +
		col(p, "user_id") +
		colOr(p, "participant_id", "''") +
		colOr(p, "role", "''") +
		colOr(p, "acceptance_status", "''") +
		colOr(p, "joined_at", "''") +
		col(p, "left_at") +
		col(p, "invited_by") +
		col(p, "requested_by") +
		`'last_read_message_id', ` + p + `.published_read_message_id, ` +
		`'last_read_seq', ` + p + `.published_read_seq, ` +
		colOr(p, "join_seq", "0") +
		colOr(p, "ghost_trail_exempt", "0") +
		col(p, "server_seq") +
		nowKey
}

// ParticipantColumnsFor is the select list of a read that serves members' rows
// to the account bound at each `?` (four of them, the caller): the columns
// ParticipantJSON carries for everyone, and on the caller's own row its own
// cursor and seen watermarks in place of the published cursor and nothing.
func ParticipantColumnsFor(p string) string {
	return p + `.conversation_id, ` + p + `.user_id, ` + p + `.participant_id, ` + p + `.role,
	       ` + p + `.acceptance_status, ` + p + `.joined_at, ` + p + `.left_at, ` + p + `.invited_by,
	       ` + p + `.requested_by, ` + p + `.join_seq, ` + p + `.ghost_trail_exempt, ` + p + `.server_seq,
	       CASE WHEN ` + p + `.user_id = ? THEN ` + p + `.last_read_message_id
	            ELSE ` + p + `.published_read_message_id END AS last_read_message_id,
	       CASE WHEN ` + p + `.user_id = ? THEN ` + p + `.last_read_seq
	            ELSE ` + p + `.published_read_seq END AS last_read_seq,
	       CASE WHEN ` + p + `.user_id = ? THEN ` + p + `.last_seen_reaction_at END AS last_seen_reaction_at,
	       CASE WHEN ` + p + `.user_id = ? THEN ` + p + `.last_seen_mention_at END AS last_seen_mention_at`
}

// RoomJSON is BuildRoomWake's row, over `group_rooms` as `r`.
func RoomJSON(r string) string {
	return `json_object(` +
		col(r, "room_id") +
		colOr(r, "conversation_id", "''") +
		colOr(r, "parent_group_id", "''") +
		colOr(r, "name", "''") +
		col(r, "description") +
		col(r, "emoji") +
		colOr(r, "is_default", "0") +
		colOr(r, "sort_order", "0") +
		colOr(r, "posting_admins_only", "0") +
		colOr(r, "created_by", "''") +
		colOr(r, "created_at", "''") +
		nowKey
}

// CurrentParticipantsJSON is the participants array of an admission snapshot
// (currentParticipants) for the conversation `convExpr` names: everyone in it
// now, never anyone who left nor a join request still pending. A json() text.
// Each entry says whether the member lifted Ghost Trail for this conversation: the admitted member learns it here or never, the grant having been
// made before they were in.
func CurrentParticipantsJSON(convExpr string) string {
	return `json((SELECT json_group_array(json_object(
	          'participant_id', cs.participant_id, 'conversation_id', cs.conversation_id,
	          'user_id', cs.user_id, 'role', cs.role,
	          'acceptance_status', COALESCE(cs.acceptance_status, 'ACCEPTED'),
	          'joined_at', cs.joined_at, 'left_at', NULL,
	          'invited_by', cs.invited_by, 'requested_by', cs.requested_by,
	          'ghost_trail_exempt', COALESCE(cs.ghost_trail_exempt, 0)))
	        FROM conversation_participants cs
	        WHERE cs.conversation_id = ` + convExpr + ` AND cs.left_at IS NULL
	          AND NOT (COALESCE(cs.acceptance_status, 'ACCEPTED') = 'PENDING' AND cs.requested_by IS NOT NULL)))`
}

// ConversationSnapshotJSON is the snapshot a member is handed of the
// conversation row `c` (a new member, a new chat): the conversation as it
// stands and everyone in it. NO PROFILES: a person's
// name reaches a device as an encrypted profile it pulls, never inside a
// handshake event, which the events log kept in the clear for a week.
func ConversationSnapshotJSON(c string) string {
	return `json_set(` + ConversationJSON(c) + `,
	          '$.participants', ` + CurrentParticipantsJSON(c+`.conversation_id`) + `)`
}

// MessageJSON is BuildMessageWake's row, over `messages` as `m`.
func MessageJSON(m string) string {
	return `json_object(` +
		col(m, "message_id") +
		colOr(m, "conversation_id", "''") +
		colOr(m, "sender_id", "''") +
		colOr(m, "encrypted_content", "''") +
		colOr(m, "content_type", "''") +
		col(m, "content_hash") +
		col(m, "reply_to_message_id") +
		colOr(m, "is_forwarded", "0") +
		col(m, "forwarded_from_message_id") +
		colOr(m, "is_edited", "0") +
		col(m, "metadata") +
		colOr(m, "encryption_version", "0") +
		colOr(m, "sent_at", "''") +
		col(m, "created_seq") +
		col(m, "edited_at") +
		col(m, "deleted_at") +
		colOr(m, "version_id", "''") +
		nowKey
}

// A FEED COPY OF A MESSAGE SAYS IT EXISTS; IT DOES NOT CARRY IT.
//
// The conversation's own event (`message.new`, `message.edited`) carries the
// row with its body, for a device that has the chat open. Every member's feed
// used to carry the same body again — N+1 copies of a ciphertext in the events
// log for a week, and a device catching up downloaded it from its feed and
// again from its owed queue. A feed copy is now a NOTICE: the ids, the version,
// where the message stands and the conversation's crypto model, which tells the
// device where the body is (its owed queue, or the conversation's history for
// an archive). Two facts, two names: a notice is never a `message.new` with
// fields missing. No key of a body may ever be added here (wakesql_test.go).

// MessageNoticeJSON is a `message.notice`, over `messages` as `m` and its
// `conversations` row as `c`. `server_seq` and `created_seq` are stamped by the
// commit (StampServerSeq | StampCreatedSeq), as on the conversation's event.
func MessageNoticeJSON(m, c string) string {
	return `json_object(` +
		col(m, "message_id") +
		colOr(m, "conversation_id", "''") +
		colOr(m, "sender_id", "''") +
		colOr(m, "version_id", "''") +
		colOr(m, "sent_at", "''") +
		colOr(c, "crypto_model", "''") +
		nowKey
}

// MessageEditNoticeJSON is a `message.edit-notice`, over `messages` as `m` and
// its `conversations` row as `c`: the edited message's new version, where it
// stands (`created_seq`, which no edit moves) and the crypto model. Its
// `server_seq` is stamped by the commit (StampServerSeq).
func MessageEditNoticeJSON(m, c string) string {
	return `json_object(` +
		col(m, "message_id") +
		colOr(m, "conversation_id", "''") +
		colOr(m, "version_id", "''") +
		col(m, "edited_at") +
		col(m, "created_seq") +
		colOr(c, "crypto_model", "''") +
		nowKey
}

// ReactionJSON is BuildReactionWake's row, over `message_reactions` as `r`.
func ReactionJSON(r string) string {
	return `json_object(` +
		col(r, "reaction_id") +
		colOr(r, "message_id", "''") +
		colOr(r, "user_id", "''") +
		colOr(r, "emoji", "''") +
		colOr(r, "created_at", "''") +
		nowKey
}
