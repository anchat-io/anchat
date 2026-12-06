package oramahost

// A ROOM'S MEMBERS ARE EXACTLY ITS GROUP'S ACCEPTED MEMBERS — IN THE SAME
// COMMIT.
//
// A member admitted to a group needs a row in each of its rooms: without one
// the room's read cursor never advances (a permanent "new messages" divider)
// and room messages never reach them. One who leaves must leave every room:
// otherwise room messages keep reaching them, a content leak. Both used to run
// after the group's own commit, a commit per room — so for a moment, or for
// good when a run stopped half-way, a member stood in the group and not its
// rooms, or out of the group and still in them. Now the admission or the
// departure carries its rooms in its own commit (Across), each room at a seq
// of its own topic, and the member's devices are owed their copies.

const (
	roomsJoined = "rooms-joined"
	roomsLeft   = "rooms-left"
)

// MirrorIntoRooms is the part of `w` — a write that admits `userID` to the
// group `groupID` as of `joinedAt` — that gives the member a row in every room
// of the group without a current one: a room they were never in, one they
// left, or one whose row is older than this membership (a departure that
// missed the rooms once). Each room announces the member on its own topic, and
// the member's feed is owed the room's conversation and the room. The room row
// is a MEMBER's: a room row records that the member is in the room
// and nothing about their right there, which is their right in the group,
// read from the group's row alone (IsAdmin). A role copied onto the room row
// would be a second fact about the same right, and it went stale the moment
// the group promoted or demoted the member. Add it with Write.Plus.
//
// THE JOIN FLOOR IS WRITTEN BY THE SAME STATEMENT: the seq announcing this
// member in this room, less one — their own join and nothing said to the room
// before it (a floor kept apart from the insert once matched no row, and every
// member received every room's whole history).
func MirrorIntoRooms(w ClientWrite, groupID, userID, joinedAt string) Write {
	from, fromArgs := w.AcrossFrom(roomsJoined, "")
	const member = `JOIN conversation_participants rp ON rp.conversation_id = m.ref AND rp.user_id = ?
	                JOIN conversations rc ON rc.conversation_id = m.ref`
	created := `json_set(` + ConversationJSON("rc") + `, '$.server_seq', s.next_seq,
	                     '$.participants', json_array(json(` + ParticipantJSON("rp") + `)))`
	const convIDs = `json_object('conversation_id', m.ref)`
	const feed = `'user/' || rp.user_id || '/feed'`
	marks, events := w.Across(Across{
		Name: roomsJoined,
		Refs: Cond{
			`SELECT gr.conversation_id AS ref FROM group_rooms gr
				   LEFT JOIN conversation_participants rp
				     ON rp.conversation_id = gr.conversation_id AND rp.user_id = ?
				  WHERE gr.parent_group_id = ?
				    AND (rp.user_id IS NULL OR rp.left_at IS NOT NULL OR rp.joined_at < ?)`,
			[]interface{}{userID, groupID, joinedAt},
		},
		Event: AcrossEvent{Type: "conversation.created", JSON: created, Joins: member, IDs: convIDs,
			JoinArgs: []interface{}{userID}},
	})
	owe := append(events, w.AcrossCopy(roomsJoined, "conversation.created", feed, created, convIDs, member, "1", userID)...)
	owe = append(owe, w.AcrossCopy(roomsJoined, "room.created", feed,
		// The room as it stands, at its own version — the parent's seq it was
		// last announced at (room-create, room-update) — never the room
		// topic's: the two are different axes, and a room copy at a room seq
		// would outrank a later room.updated on every device that took it.
		`json_set(`+RoomJSON("gr")+`, '$.server_seq', COALESCE(gr.server_seq, 0))`,
		`json_object('room_id', gr.room_id, 'conversation_id', m.ref, 'parent_group_id', gr.parent_group_id)`,
		member+` JOIN group_rooms gr ON gr.conversation_id = m.ref`, "2", userID)...)
	return Write{
		Marks: marks,
		Change: []DBOp{Exec(
			`INSERT INTO conversation_participants
			   (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, join_seq, server_seq)
			 SELECT m.ref || ':' || ?, m.ref, ?, 'MEMBER',
			        'ACCEPTED', ?, MAX(s.next_seq - 1, 0), s.next_seq
			 `+from+`
			 ON CONFLICT(conversation_id, user_id) DO UPDATE SET
			   left_at = NULL,
			   acceptance_status = 'ACCEPTED',
			   role = excluded.role,
			   joined_at = excluded.joined_at,
			   join_seq = excluded.join_seq,
			   server_seq = excluded.server_seq`,
			append([]interface{}{userID, userID, joinedAt}, fromArgs...)...,
		)},
		Owe: owe,
	}
}

// LeaveRooms is the part of `w` — a write by which `userID` leaves the group
// `groupID` at `leftAt` — that takes the member out of every room of the group
// they are still in: the row left and stamped with the room's seq, their
// privacy exceptions there ended, the departure announced on the
// room's topic and owed to the member's own feed, where their client drops the
// room. A room they were never in is neither touched nor announced. Add it
// with Write.Plus.
func LeaveRooms(w ClientWrite, groupID, userID, leftAt string) Write {
	return LeaveRoomsWhere(w, groupID, userID, leftAt, w.Applied())
}

// LeaveRoomsWhere is LeaveRooms only where `cond` holds when its rooms are
// marked — for a departure that rides another change and applies only where
// that change says (block-group's leave). Its Marks then go into Change after
// the statements `cond` reads.
func LeaveRoomsWhere(w ClientWrite, groupID, userID, leftAt string, cond Cond) Write {
	in := w.In(roomsLeft, "conversation_id")
	const member = `JOIN conversation_participants rp ON rp.conversation_id = m.ref AND rp.user_id = ?`
	const removed = `json_object('conversation_id', m.ref, 'user_id', rp.user_id, 'left_at', rp.left_at,
	                             'server_seq', s.next_seq, 'server_timestamp', (unixepoch('now') * 1000))`
	const ids = `json_object('conversation_id', m.ref, 'user_id', rp.user_id)`
	marks, events := w.AcrossWhere(cond, Across{
		Name: roomsLeft,
		Refs: Cond{
			`SELECT gr.conversation_id AS ref FROM group_rooms gr
				   JOIN conversation_participants rp
				     ON rp.conversation_id = gr.conversation_id AND rp.user_id = ? AND rp.left_at IS NULL
				  WHERE gr.parent_group_id = ?`,
			[]interface{}{userID, groupID},
		},
		Event: AcrossEvent{Type: "participant.removed", JSON: removed, Joins: member, IDs: ids,
			JoinArgs: []interface{}{userID}},
	})
	return Write{
		Marks: marks,
		Change: []DBOp{
			// The role is left as the row holds it: a room row's role is MEMBER
			// always — the row says the member is in the room, and a
			// member's right there is their right in the GROUP, which IsAdmin
			// reads from the group's row alone — so there is no role on it to end
			// (the group's own departure ends the group row's role,
			// RoleOnReturnSQL), and a return writes MEMBER again (MirrorIntoRooms).
			Exec(`UPDATE conversation_participants
			      SET left_at = ?, server_seq = `+AcrossSeqOf("conversation_participants.conversation_id")+`
			      WHERE user_id = ? AND left_at IS NULL AND `+in.SQL,
				append([]interface{}{leftAt, userID}, in.Args...)...),
			Exec(`DELETE FROM conversation_privacy_exceptions WHERE user_id = ? AND `+in.SQL,
				append([]interface{}{userID}, in.Args...)...),
			Exec(`UPDATE conversation_participants SET ghost_trail_exempt = 0
			      WHERE user_id = ? AND ghost_trail_exempt != 0 AND `+in.SQL,
				append([]interface{}{userID}, in.Args...)...),
		},
		Owe: append(events, w.AcrossCopy(roomsLeft, "participant.removed-self", `'user/' || rp.user_id || '/feed'`,
			removed, ids, member, "1", userID)...),
	}
}
