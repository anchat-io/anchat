// room-delete — handler for `room.delete`. OWNER/ADMIN of parent group only.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	RoomID    string `json:"room_id"`
	DeletedAt string `json:"deleted_at"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.RoomID == "" {
		oh.AckError("VALIDATION_FAILED", "room_id required", false)
		return
	}
	if req.DeletedAt == "" {
		oh.AckError("VALIDATION_FAILED", "deleted_at required", false)
		return
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}

	// Right after auth, before the room lookup and the admin gate: the deletion removes the very row the lookup
	// reads, so a deletion that landed and is sent again would otherwise be
	// refused NOT_FOUND — answered as it was here instead, once the copies it
	// still owes are delivered. Those copies are filed under its record's key,
	// which names the op and the caller: never a key a conversation's own copies
	// could hold (filed under `room:<id>`, a room's
	// copies shared a key space with every group's).
	w, done := oh.BeginWrite("room.delete", caller, oh.RequestKey(req.RoomID, "delete"), req)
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
		oh.AckError("NOT_FOUND", "room not found", false)
		return
	}
	parentGroupID := rows[0].Parent
	roomConvID := rows[0].ConvID
	if !oh.IsAdmin(parentGroupID, caller) {
		oh.AckError("AUTH_FORBIDDEN", "only OWNER or ADMIN can delete rooms", false)
		return
	}

	// ONE commit of a size that does not grow with the group: the
	// row, the tombstone, the members leaving, the exceptions, room.deleted on
	// the parent topic — the room entity's home — one copy owed to every
	// accepted member's feed (#9), and the record. The deletion empties the
	// room, not its group: the audience is the parent's accepted members, which
	// the commit leaves as it found them, so the commit selects them itself
	// (one statement, however many) rather than a list read before it. Every
	// copy carries the parent topic's seq as server_seq (C2/C3);
	// applyRoomDeleted is a topic-agnostic tombstone, so a copy delivered twice
	// changes nothing.
	//
	// It applies only while the room is there: two admins deleting it at once
	// both pass the lookup, and the second finds it gone at its commit — the
	// deletion made another way, answered as done, announcing nothing again.
	home := "conversation/" + parentGroupID
	ids := map[string]string{
		"room_id":         req.RoomID,
		"parent_group_id": parentGroupID,
	}
	// The room's own conversation too: a device that never held the room
	// still ends it, and erases it, on the delete alone.
	data := map[string]interface{}{
		"room_id":          req.RoomID,
		"parent_group_id":  parentGroupID,
		"conversation_id":  roomConvID,
		"server_timestamp": oh.NowMillis(),
	}
	//
	// And only while the caller is still an owner or admin of the parent: the read above names the refusal; a demotion landing
	// after it deletes nothing, refused by name.
	applied := w.Applied()
	roomThere := oh.Cond{
		SQL:  `EXISTS (SELECT 1 FROM group_rooms WHERE room_id = ? AND conversation_id = ? AND parent_group_id = ?)`,
		Args: []interface{}{req.RoomID, roomConvID, parentGroupID},
	}
	w.Commit(oh.Write{
		Home:  home,
		Guard: oh.AndCond(oh.AdminStands(parentGroupID, caller), roomThere),
		Change: []oh.DBOp{
			oh.Exec(`DELETE FROM group_rooms WHERE room_id = ? AND `+applied.SQL,
				append([]interface{}{req.RoomID}, applied.Args...)...),
			oh.Exec(
				`UPDATE conversations SET status = 'DELETED', deleted_at = ? WHERE conversation_id = ? AND `+applied.SQL,
				append([]interface{}{req.DeletedAt, roomConvID}, applied.Args...)...,
			),
			// Mark the room's participants left so message-create's membership
			// gate blocks sends to the now-deleted room: the gate checks
			// left_at, never status=DELETED, so a tombstoned-but-still-joined room
			// would still accept messages otherwise.
			oh.Exec(
				`UPDATE conversation_participants SET left_at = ?
				 WHERE conversation_id = ? AND left_at IS NULL AND `+applied.SQL,
				append([]interface{}{req.DeletedAt, roomConvID}, applied.Args...)...,
			),
			// Any privacy exception still held on the room ends with it.
			oh.Exec(`DELETE FROM conversation_privacy_exceptions WHERE conversation_id = ? AND `+applied.SQL,
				append([]interface{}{roomConvID}, applied.Args...)...),
			oh.Exec(
				`UPDATE conversation_participants SET ghost_trail_exempt = 0
				 WHERE conversation_id = ? AND ghost_trail_exempt != 0 AND `+applied.SQL,
				append([]interface{}{roomConvID}, applied.Args...)...,
			),
		},
		Event: w.Event(home, "room.deleted", data, ids, oh.StampServerSeq),
		Owe: w.OweToSelected(home, oh.Copy{Kind: oh.CopyEvent, EventType: "room.deleted", Data: data, IDs: ids,
			Stamp: oh.StampServerSeq}, oh.AcceptedFeeds(parentGroupID)),
	}, oh.Done(nil), oh.AdminRefusal(parentGroupID, caller, oh.Done(map[string]interface{}{"room_id": req.RoomID})))
}
