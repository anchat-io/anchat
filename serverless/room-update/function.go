// room-update — handler for `room.update`. Renames or re-orders a room.
package main

import (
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
	// The columns the request names, in one statement whatever they are.
	update := oh.SparseSet(columns, req.Changes)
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
		oh.AckError("AUTH_FORBIDDEN", "only OWNER or ADMIN can update rooms", false)
		return
	}

	// ONE COMMIT: the edit, room.updated on the parent topic — the
	// room entity's home — and a copy owed to every accepted member's feed
	// (#9), each built from the room's row as the commit wrote it and carrying
	// the parent's seq as server_seq (C2/C3), so the client's monotonic guard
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
	}, oh.Done(nil), oh.AdminRefusal(parentGroupID, caller,
		d.RefusalOr(roomThere, oh.Refused("NOT_FOUND", "no_room"))))
}
