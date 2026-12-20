// room-create — handler for `room.create`. Creates a sub-conversation under
// a parent group (group rooms / threads). Only group admins can create rooms.
//
// A room IS a conversation (separate conversation_id) but tracks its
// `parent_group_id` in the group_rooms table so the parent's UI can list it.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	RoomID         string `json:"room_id"`
	ConversationID string `json:"conversation_id"` // the room's own conversation
	ParentGroupID  string `json:"parent_group_id"`
	CreatedBy      string `json:"created_by"`
	Name           string `json:"name"`
	Description    string `json:"description,omitempty"`
	Emoji          string `json:"emoji,omitempty"`
	SortOrder      int    `json:"sort_order,omitempty"`
	CreatedAt      string `json:"created_at"`
	// 1: the room is born read only — only the owner and admins of its group
	// post in it (oramahost/roomposting.go). Written in the same insert as the
	// room, never set by an update after it: a member could post in between.
	// Absent (an older build) is 0, open to every member.
	PostingAdminsOnly interface{} `json:"posting_admins_only,omitempty"`
}

// roomSet names the one conversation the creation marks (oh.Across): the
// room's own, at a seq of its own topic.
const roomSet = "room"

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.RoomID == "" || req.ConversationID == "" || req.ParentGroupID == "" || req.Name == "" {
		oh.AckError("VALIDATION_FAILED", "room_id, conversation_id, parent_group_id, name required", false)
		return
	}
	if req.CreatedAt == "" {
		oh.AckError("VALIDATION_FAILED", "created_at required", false)
		return
	}

	// Every field the room is born with, bounded: its row
	// rides every member's feed.
	for _, f := range []struct{ column, value string }{
		{"name", req.Name}, {"description", req.Description}, {"emoji", req.Emoji},
	} {
		if problem := oh.TextProblem(f.column, f.value); problem != "" {
			oh.AckErrorWithDetails("VALIDATION_FAILED", problem, false,
				map[string]interface{}{"reason": oh.ReasonFieldTooLong, "field": f.column})
			return
		}
	}
	if problem := oh.GroupFieldProblem("sort_order", float64(req.SortOrder)); problem != "" {
		oh.AckErrorWithDetails("VALIDATION_FAILED", problem, false,
			map[string]interface{}{"reason": oh.ReasonFieldType, "field": "sort_order"})
		return
	}
	// A flag is the 0 or 1 it was checked to be — a JSON boolean or the number
	// 0 or 1, never a string — and is written as that number.
	postingAdminsOnly := 0
	if req.PostingAdminsOnly != nil {
		if problem := oh.GroupFieldProblem("posting_admins_only", req.PostingAdminsOnly); problem != "" {
			oh.AckErrorWithDetails("VALIDATION_FAILED", problem, false,
				map[string]interface{}{"reason": oh.ReasonFieldType, "field": "posting_admins_only"})
			return
		}
		postingAdminsOnly = oh.FlagValue(req.PostingAdminsOnly)
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	if caller != req.CreatedBy {
		oh.AckError("AUTH_FORBIDDEN", "created_by must match caller", false)
		return
	}

	// Right after auth, before the admin gate:
	// a room this caller created and sends again is answered as it was — never
	// refused because they are no admin of the group any more.
	//
	// The key names the room, its conversation and its parent: the same room id sent naming another conversation or another
	// group is another request, judged by the gates as the new room it is.
	w, done := oh.BeginWrite("room.create", caller,
		oh.RequestKey(req.RoomID, req.ConversationID, req.ParentGroupID), req)
	if done {
		return
	}

	if !oh.IsAdmin(req.ParentGroupID, caller) {
		oh.AckError("AUTH_FORBIDDEN", "only OWNER or ADMIN can create rooms", false)
		return
	}

	// A ROOM OF A PRIVATE GROUP IS REFUSED BY NAME (migration 0212). A
	// room is a conversation of its own that takes its parent's crypto model
	// (migration 0050), and the only model the server holds is the archive: a
	// private group's rooms are rooms of a group that lives on its members'
	// phones, signed into its chain. The parent's model is read rather than
	// assumed, so a parent that somehow is not an archive is refused here, with
	// the name the client reads, instead of by the schema's trigger under the
	// insert below.
	var parentModel []struct {
		CryptoModel string `json:"crypto_model"`
	}
	if !oh.DBQueryInto(
		`SELECT crypto_model FROM conversations WHERE conversation_id = ? LIMIT 1`,
		[]interface{}{req.ParentGroupID}, &parentModel,
	) || len(parentModel) == 0 {
		// Refuse rather than default: a parent that cannot be read is a parent
		// whose model we do not know.
		oh.AckError("STORAGE_ERROR", "failed to read parent group crypto model", true)
		return
	}
	if parentModel[0].CryptoModel != "archive" {
		// Read only included: a private group's rooms are its signed state,
		// which holds no posting rule, and none of them is created here.
		oh.AckError(oh.PrivateGroupNotOnServer, "a private group's rooms are the members' own", false)
		return
	}

	// THE ROOM IS BORN IN ONE COMMIT, on two axes.
	//
	// The room's conversation row and its members live on the ROOM's topic —
	// every later change to them (MirrorIntoRooms, LeaveRooms) is announced at
	// the room's seq — so they are born on it: the room is marked (oh.Across),
	// its topic takes a seq, every member row records that seq, and the
	// room's own topic carries the conversation.created that seq stands for.
	// Announced at the PARENT's seq, as they once were, a room row stood on
	// another axis, and a departure from the room (a small room seq) lost to
	// the creation (a large parent seq) on every device: the member stayed in
	// the room.
	//
	// The room ENTITY (group_rooms) lives on the parent group's topic, its
	// home: room.created, room.updated and room.deleted are all announced
	// there, at the parent's seq, which every copy carries as server_seq
	// so the client's monotonic guard compares one axis whichever
	// topic delivered it. That seq is the one the answer carries.
	//
	// The ids are the client's, and inserted plainly: an id another row holds
	// — another account's room, a DM, another group — fails the commit and is
	// refused CONFLICT taken (inserted DO NOTHING, a room
	// created over another account's ids put this group's members into that
	// conversation and announced it to them).
	home := "conversation/" + req.ParentGroupID
	roomIDs := map[string]string{
		"room_id":         req.RoomID,
		"conversation_id": req.ConversationID,
		"parent_group_id": req.ParentGroupID,
	}
	// The room's conversation as the commit wrote it, its members embedded,
	// at the room's seq: what applyConversationUpserted needs to create each
	// member's row for the room — without one, a room's read
	// cursor never advances and its unread join is NULL. Read from the row,
	// never retyped from the request, so it cannot omit a column the table
	// has (crypto_model once was, and the first send into the room was
	// refused).
	conversation := `json_set(` + oh.ConversationJSON("rc") + `, '$.server_seq', s.next_seq,
	  '$.participants', json((SELECT json_group_array(json(` + oh.ParticipantJSON("pa") + `))
	                          FROM conversation_participants pa WHERE pa.conversation_id = m.ref)))`
	const convIDs = `json_object('conversation_id', m.ref)`
	const roomConv = `JOIN conversations rc ON rc.conversation_id = m.ref`
	const member = `JOIN conversation_participants fm ON fm.conversation_id = m.ref AND fm.left_at IS NULL ` + roomConv
	marks, roomEvent := w.Across(oh.Across{
		Name:  roomSet,
		Refs:  oh.Cond{SQL: `SELECT ? AS ref`, Args: []interface{}{req.ConversationID}},
		Event: oh.AcrossEvent{Type: "conversation.created", JSON: conversation, Joins: roomConv, IDs: convIDs},
	})
	// The room's members are its parent's accepted members as the commit
	// finds them, each a MEMBER of the room — one statement, whatever the
	// group's size. The role is not carried over from the group: a
	// member's right in a room is their right in the group, read from the
	// group's row alone (IsAdmin), and a copy of it here would be a second
	// fact that goes stale when the group promotes or demotes them.
	members, membersArgs := w.AcrossFrom(roomSet,
		`JOIN conversation_participants g ON g.conversation_id = ? AND g.left_at IS NULL
		   AND COALESCE(g.acceptance_status, 'ACCEPTED') = 'ACCEPTED'`, req.ParentGroupID)
	// GUARDED on the caller still an owner or admin of the parent group as the
	// commit starts: the read above names the refusal; a
	// demotion landing after it creates no room. Every statement waits on it:
	// the marks (Across), and the two inserts below.
	applied := w.Applied()
	change := []oh.DBOp{
		// CHANNEL (not GROUP) so the client's
		// GroupEncryption.resolveTargetConversationId CHANNEL branch runs for
		// rooms cross-device and resolves the parent group's key. The
		// client createGroupRoom use-case writes CHANNEL locally — server must
		// match.
		oh.Exec(
			`INSERT INTO conversations
			   (conversation_id, conversation_type, name, description,
			    created_by, created_at, updated_at,
			    encryption_version, status, crypto_model, last_seq)
			 SELECT ?, 'CHANNEL', ?, ?, ?, ?, ?, 3, 'ACTIVE', 'archive', 0 WHERE `+applied.SQL,
			append([]interface{}{req.ConversationID, req.Name, nullIfEmpty(req.Description),
				req.CreatedBy, req.CreatedAt, req.CreatedAt}, applied.Args...)...,
		),
		// group_rooms entry that links the room back to its parent.
		oh.Exec(
			// The row keeps the version it is announced at — the parent's seq,
			// the room's axis — so a copy of it sent later (a member mirrored
			// into the room, oramahost/rooms.go) carries that same version.
			`INSERT INTO group_rooms
			   (room_id, conversation_id, parent_group_id, name, description, emoji,
			    sort_order, posting_admins_only, created_by, created_at, server_seq)
			 SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, `+oh.SeqRefSQL()+` WHERE `+applied.SQL,
			append([]interface{}{req.RoomID, req.ConversationID, req.ParentGroupID,
				req.Name, nullIfEmpty(req.Description), nullIfEmpty(req.Emoji),
				req.SortOrder, postingAdminsOnly, req.CreatedBy, req.CreatedAt, home}, applied.Args...)...,
		),
		oh.Exec(
			`INSERT INTO conversation_participants
			   (participant_id, conversation_id, user_id, role,
			    acceptance_status, joined_at, server_seq)
			 SELECT m.ref || ':' || g.user_id, m.ref, g.user_id, 'MEMBER',
			        'ACCEPTED', ?, s.next_seq
			 `+members,
			append([]interface{}{req.CreatedAt}, membersArgs...)...,
		),
	}
	// HOW MANY ROOMS THE GROUP HOLDS, held in the commit: every room mirrors every
	// member of its group, so rooms multiply the group's rows. This statement fails
	// on the new room's own key when the group's rooms, the new one counted, exceed
	// oh.PublicGroupMaxRooms. A group already over it keeps its rooms.
	// MUTATION: the statement dropped — one admin makes rooms without end.
	roomLimitAt := len(change)
	change = append(change, oh.Exec(
		`INSERT INTO group_rooms SELECT * FROM group_rooms
		  WHERE room_id = ? AND `+applied.SQL+`
		    AND (SELECT COUNT(*) FROM group_rooms WHERE parent_group_id = ?) > ?`,
		append(append([]interface{}{req.RoomID}, applied.Args...),
			req.ParentGroupID, oh.PublicGroupMaxRooms)...,
	))
	// Every member's feed is told of the room's conversation —
	// at the room's seq — and then of the room — at the parent's — so an idle
	// member resolves the room's parent and holds its row before a room
	// message reaches their feed. The parts order the two on each feed.
	owe := append(roomEvent, w.AcrossCopy(roomSet, "conversation.created",
		`'user/' || fm.user_id || '/feed'`, conversation, convIDs, member, "1")...)
	owe = append(owe, w.OweRows(home, oh.Copy{
		Kind: oh.CopyEvent, EventType: "room.created", IDs: roomIDs, Stamp: oh.StampServerSeq,
		Part: roomSet + "/" + req.ConversationID + "/2",
	}, oh.RowData{
		Topic: `'user/' || fm.user_id || '/feed'`,
		JSON:  oh.RoomJSON("r"),
		From: `FROM group_rooms r
		       JOIN conversation_participants fm ON fm.conversation_id = r.conversation_id AND fm.left_at IS NULL
		       WHERE r.room_id = ?`,
		Args: []interface{}{req.RoomID},
	})...)
	w.Commit(oh.Write{
		Home:   home,
		Guard:  oh.AdminStands(req.ParentGroupID, caller),
		Marks:  marks,
		Change: change,
		Event: w.EventFrom(home, "room.created", oh.RoomJSON("r"), `FROM group_rooms r WHERE r.room_id = ?`,
			[]interface{}{req.RoomID}, roomIDs, oh.StampServerSeq),
		Owe: owe,
		Taken: func(at int) bool {
			if at != roomLimitAt {
				return false
			}
			oh.AckErrorWithDetails("CONFLICT", oh.RoomLimitMessage, false,
				map[string]interface{}{"reason": oh.ReasonRoomLimit, "limit": oh.PublicGroupMaxRooms})
			return true
		},
	}, oh.Done(map[string]interface{}{
		"room_id":          req.RoomID,
		"conversation_id":  req.ConversationID,
		"server_timestamp": oh.NowMillis(),
	}), oh.Refused("AUTH_FORBIDDEN", oh.ReasonNotAnAdmin))
}

func nullIfEmpty(s string) interface{} {
	if s == "" {
		return nil
	}
	return s
}
