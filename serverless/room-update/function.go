// room-update — handler for `room.update`. Renames or re-orders a room, or
// sets who may post in it (`posting_admins_only`, oramahost/roomposting.go).
package main

import (
	"encoding/json"

	oh "anchat/serverless/oramahost"
)

type request struct {
	RoomID  string                 `json:"room_id"`
	Nonce   string                 `json:"nonce"`
	Changes map[string]interface{} `json:"changes"`
	// How far the deciding device had read the parent group's topic — the
	// room's home — when the admin decided: a pointer,
	// because 0 is an answer and absent is not.
	BaseSeq *uint64 `json:"base_seq"`
}

var columns = []string{
	"name",
	"description",
	"emoji",
	"sort_order",
	// 1: only the owner and admins of the room's group post in it. A request
	// that does not name it keeps it (an older build renaming the room).
	"posting_admins_only",
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.RoomID == "" || len(req.Changes) == 0 {
		oh.AckError("VALIDATION_FAILED", "room_id and changes required", false)
		return
	}
	// The nonce is what tells one edit of this room from the next. The key
	// joined below is never empty even when the nonce is, so BeginWrite cannot
	// refuse it: refused here, as BeginWrite refuses a request with no key —
	// accepted, every nonce-less edit of the room would share one record, and
	// the second be answered as the first's success.
	if req.Nonce == "" {
		oh.AckReason("VALIDATION_FAILED", "request_key_required", false, nil)
		return
	}
	// Every value typed and bounded before anything reads it:
	// a room's row rides every member's feed. In the allowlist's order, so the
	// same request is refused for the same field every time.
	for _, col := range columns {
		if v, ok := req.Changes[col]; ok {
			if problem := oh.GroupFieldProblem(col, v); problem != "" {
				oh.AckErrorWithDetails("VALIDATION_FAILED", problem, false,
					map[string]interface{}{"reason": oh.FieldProblemReason(problem), "field": col})
				return
			}
		}
	}
	// The columns the request names, in one statement whatever they are. A
	// flag is written as the 0 or 1 it was checked to be, never a JSON boolean.
	changes := make(map[string]interface{}, len(req.Changes))
	for k, v := range req.Changes {
		changes[k] = v
	}
	if v, ok := changes["posting_admins_only"]; ok {
		changes["posting_admins_only"] = oh.FlagValue(v)
	}
	update := oh.SparseSet(columns, changes)
	if len(update.Changed) == 0 {
		oh.AckError("VALIDATION_FAILED", "no allowed fields in changes", false)
		return
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}

	// Right after auth, before the room lookup and the admin gate: an edit this caller made and sends again is
	// answered as it was — never written again over an edit made since, and
	// never refused because the room has gone since.
	w, done := oh.BeginWrite("room.update", caller, oh.RequestKey(req.RoomID, "update", req.Nonce), req)
	if done {
		return
	}

	var rows []struct {
		ConvID string `json:"conversation_id"`
		Parent string `json:"parent_group_id"`
	}
	if !oh.DBQueryInto(
		`SELECT conversation_id, parent_group_id FROM group_rooms WHERE room_id = ? LIMIT 1`,
		[]interface{}{req.RoomID}, &rows,
	) {
		oh.AckError("STORAGE_ERROR", "could not read the room", true)
		return
	}
	if len(rows) == 0 {
		oh.AckReason("NOT_FOUND", "no_room", false, nil)
		return
	}
	parentGroupID := rows[0].Parent
	// What the deciding device knew of the fields this edit sets: judged in the commit below, per field, so two admins editing
	// different fields of one room both land, and an edit of a field another
	// admin changed since the device last read the group is refused
	// `stale_write`. The room's home is its parent's topic.
	home := "conversation/" + parentGroupID
	d, ok := oh.Decide(caller, home, "room", req.RoomID, update.Names, req.BaseSeq)
	if !ok {
		return
	}
	if !oh.IsAdmin(parentGroupID, caller) {
		refusedWithRoom(home, req.RoomID, caller, "AUTH_FORBIDDEN", "only OWNER or ADMIN can update rooms", oh.ReasonNotAnAdmin)
		return
	}

	// ONE COMMIT: the edit, room.updated on the parent topic — the
	// room entity's home — and a copy owed to every accepted member's feed,
	// each built from the room's row as the commit wrote it and carrying
	// the parent's seq as server_seq, so the client's monotonic guard
	// compares one axis whichever topic delivered it.
	//
	// The edit applies only while the room is there: a room deleted between
	// the lookup and the commit is refused NOT_FOUND, as the lookup refuses it,
	// and nothing is written or announced — a room.updated for a room gone
	// would put a nameless room back on every device.
	ids := map[string]string{
		"room_id":         req.RoomID,
		"parent_group_id": parentGroupID,
	}
	applied := w.Applied()
	roomThere := oh.Cond{SQL: `EXISTS (SELECT 1 FROM group_rooms WHERE room_id = ? AND parent_group_id = ?)`,
		Args: []interface{}{req.RoomID, parentGroupID}}
	// And the caller still an owner or admin of the parent as the commit starts: the read above names the refusal; a demotion landing
	// after it edits nothing, refused by name.
	w.Commit(oh.Write{
		Home:  home,
		Guard: d.Within(oh.AndCond(oh.AdminStands(parentGroupID, caller), roomThere)),
		// The row keeps the version it is announced at (room-create says why).
		Change: []oh.DBOp{oh.Exec(`UPDATE group_rooms SET `+update.Set+`, server_seq = `+oh.SeqRefSQL()+`
		                           WHERE room_id = ? AND `+applied.SQL,
			append(append(update.Args, home, req.RoomID), applied.Args...)...), d.Record(w)},
		Event: w.EventFrom(home, "room.updated", oh.RoomJSON("r"), `FROM group_rooms r WHERE r.room_id = ?`,
			[]interface{}{req.RoomID}, ids, oh.StampServerSeq),
		Owe: w.OweRows(home, oh.Copy{Kind: oh.CopyEvent, EventType: "room.updated", IDs: ids, Stamp: oh.StampServerSeq},
			oh.RowData{
				Topic: `'user/' || p.user_id || '/feed'`,
				JSON:  oh.RoomJSON("r"),
				From: `FROM group_rooms r
				       JOIN conversation_participants p ON p.conversation_id = r.parent_group_id
				        AND p.left_at IS NULL AND COALESCE(p.acceptance_status, 'ACCEPTED') = 'ACCEPTED'
				       WHERE r.room_id = ?`,
				Args: []interface{}{req.RoomID},
			}),
	}, oh.Done(nil), oh.AdminRefusalAs(parentGroupID, caller, notAnAdmin(home, req.RoomID, parentGroupID, caller),
		d.RefusalOrRestoring(roomThere, oh.Refused("NOT_FOUND", "no_room"), staleRestore(home, req.RoomID))))
}

// A REFUSED EDIT SENDS THE ROOM BACK AS THE SERVER HOLDS IT.
//
// The edit was written to the device's own row before the server saw it, and a
// refused edit is never sent again: nothing else brings the row back. For a
// name that is cosmetic; for who may post it opens or closes a composer
// wrongly on that one phone. Shaped as conversation-update's group restore —
// details.topic, details.server_seq, details.restore{type, data} — and applied
// by the device the same way (the flusher's restoreFromRefusal). Sent only to
// a caller still in the group — an accepted member or a pending invitee, never
// a join request: one who is not is told no and given nothing of it.
//
// `server_seq` is the parent topic's tip as the refusal reads it, on the row
// and in the details alike: the row read reflects every event at or below it,
// and a device that already stands at that seq takes it again
// (GroupRoomRepository.upsertFromSync applies an equal seq).

// roomRestoreJSON is the room as `r` holds it, every key a room event carries,
// at the parent topic's tip. Args: the topic.
func roomRestoreJSON(r string) string {
	return `json_set(` + oh.RoomJSON(r) + `, '$.server_seq',
	         COALESCE((SELECT next_seq FROM event_seq WHERE topic = ?), 0))`
}

// inTheGroupSQL holds when `?` (the caller) is in the room's parent group,
// over `r`: a current row that is no join request.
func inTheGroupSQL(r string) string {
	return `EXISTS (SELECT 1 FROM conversation_participants p
	                WHERE p.conversation_id = ` + r + `.parent_group_id AND p.user_id = ? AND p.left_at IS NULL
	                  AND NOT ` + oh.JoinRequestRowSQL("p") + `)`
}

type roomRestore struct {
	// The room as JSON text: the host answers a TEXT column as a string.
	Data      string `json:"data"`
	ServerSeq int64  `json:"server_seq"`
}

// refusedWithRoom answers `code` for `reason`, for good, and carries the room
// back when the caller is still in its group. A read that failed is said,
// retryable: the refusal is not turned into one without its restore.
func refusedWithRoom(home, roomID, caller, code, message, reason string) {
	var rows []roomRestore
	if !oh.DBQueryInto(
		`SELECT `+roomRestoreJSON(`r`)+` AS data,
		        COALESCE((SELECT next_seq FROM event_seq WHERE topic = ?), 0) AS server_seq
		 FROM group_rooms r
		 WHERE r.room_id = ? AND `+inTheGroupSQL(`r`),
		[]interface{}{home, home, roomID, caller}, &rows,
	) {
		oh.AckError("STORAGE_ERROR", "could not read the room for its refusal", true)
		return
	}
	details := map[string]interface{}{"reason": reason}
	if len(rows) == 1 {
		details["topic"] = home
		details["server_seq"] = rows[0].ServerSeq
		details["restore"] = map[string]interface{}{"type": "room.updated", "data": json.RawMessage(rows[0].Data)}
	}
	oh.AckErrorWithDetails(code, message, false, details)
}

// notAnAdmin is the commit's refusal when the caller is no owner or admin of
// the group any more (AUTH_FORBIDDEN not_an_admin), carrying the room back as
// refusedWithRoom does.
func notAnAdmin(home, roomID, parentGroupID, caller string) oh.Answer {
	return oh.RefusedFrom(`json_object('result', NULL, 'error', json_object(
		'code', 'AUTH_FORBIDDEN', 'message', 'not_an_admin', 'retryable', json('false'),
		'details', json_object('reason', 'not_an_admin', 'topic', ?,
		  'server_seq', COALESCE((SELECT next_seq FROM event_seq WHERE topic = ?), 0),
		  'restore', (SELECT json_object('type', 'room.updated', 'data', json(`+roomRestoreJSON(`r`)+`))
		                FROM group_rooms r
		               WHERE r.room_id = ? AND r.parent_group_id = ? AND `+inTheGroupSQL(`r`)+`))))`,
		home, home, home, roomID, parentGroupID, caller)
}

// staleRestore is the room as the server holds it, sent back with a stale
// edit's refusal as the `room.updated` its apply reads.
func staleRestore(home, roomID string) oh.Restore {
	return oh.Restore{
		Type: "room.updated",
		JSON: roomRestoreJSON("r"),
		From: `FROM group_rooms r WHERE r.room_id = ?`,
		Args: []interface{}{home, roomID},
	}
}
