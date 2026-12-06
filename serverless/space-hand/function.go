// space-hand — handler for the `space.hand` op.
//
// A participant raises or lowers their own hand. Server state rather than a
// passing signal, so a device joining later sees who is waiting, in order.
// Every change is announced to every member, so a hand changes at most once
// every 2 s per seat.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	SpaceID  string `json:"space_id"`
	DeviceID string `json:"device_id"`
	Raised   bool   `json:"raised"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.SpaceID == "" || req.DeviceID == "" {
		oh.AckError("VALIDATION_FAILED", "space_id and device_id required", false)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	// A hand is raised by the seated device itself, through its own session
	// (oh.RequireActiveDevice).
	if !oh.RequireActiveDevice(caller, req.DeviceID) {
		return
	}
	s, found, ok := oh.LoadSpace(req.SpaceID)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read the Space", true)
		return
	}
	if !found {
		oh.AckError("NOT_FOUND", "no such Space", false)
		return
	}
	if s.Live == 0 {
		oh.AckError("SPACE_ENDED", "this Space has ended", false)
		return
	}
	if role, ok := oh.GroupRole(s.ConversationID, caller); !ok {
		oh.AckError("STORAGE_ERROR", "could not read group membership", true)
		return
	} else if role == "" {
		oh.AckError("AUTH_FORBIDDEN", "only members of the group take part", false)
		return
	}
	seatKey, raised, seated, ok := handOf(s.SpaceID, caller, req.DeviceID)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read the seat", true)
		return
	}
	if !seated {
		oh.AckError("NOT_FOUND", "not in this Space", false)
		return
	}
	if raised == req.Raised {
		oh.AckOk(map[string]interface{}{"space_id": s.SpaceID, "raised": req.Raised, "deduped": true})
		return
	}

	at := oh.NowIso()
	var raisedAt interface{}
	wasDown := 0 // the hand this call changes: down before a raise, up before a lower
	if req.Raised {
		raisedAt = at
		wasDown = 1
	}
	ops := []oh.DBOp{oh.Exec(
		`UPDATE space_participants SET hand_raised_at = ?, hand_changed_at = ?
		 WHERE space_id = ? AND seat_key = ? AND user_id = ? AND left_at IS NULL
		   AND (hand_raised_at IS NULL) = ?
		   AND (hand_changed_at IS NULL
		        OR hand_changed_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-2 seconds'))`,
		raisedAt, at, s.SpaceID, seatKey, caller, wasDown,
	)}
	applied, err := oh.SpaceCommit(s.ConversationID, ops,
		`EXISTS (SELECT 1 FROM space_participants
		         WHERE space_id = ? AND seat_key = ? AND hand_changed_at = ?)`,
		[]interface{}{s.SpaceID, seatKey, at},
		"space.hand",
		map[string]interface{}{
			"space_id":        s.SpaceID,
			"conversation_id": s.ConversationID,
			"user_id":         caller,
			"seat_key":        seatKey,
			"hand_raised_at":  raisedAt,
			// When the hand changed: a device orders a hand it hears twice —
			// here and in a join answer's list — by this, not by arrival.
			"hand_changed_at": at,
		})
	if err != nil {
		oh.AckDBError("space-hand: commit failed", err)
		return
	}
	if !applied {
		oh.AckError("RATE_LIMITED", "a hand changes at most once every 2 seconds", true)
		return
	}
	oh.AckOk(map[string]interface{}{"space_id": s.SpaceID, "raised": req.Raised})
}

// handOf is the seat of the caller's device and whether its hand is raised —
// seated=false when the device holds no seat.
func handOf(spaceID, userID, deviceID string) (seatKey string, raised bool, seated bool, ok bool) {
	var rows []struct {
		SeatKey string `json:"seat_key"`
		Raised  int    `json:"raised"`
	}
	if !oh.DBQueryInto(
		`SELECT seat_key, CASE WHEN hand_raised_at IS NULL THEN 0 ELSE 1 END AS raised
		 FROM space_participants
		 WHERE space_id = ? AND user_id = ? AND device_id = ? AND left_at IS NULL LIMIT 1`,
		[]interface{}{spaceID, userID, deviceID},
		&rows,
	) {
		return "", false, false, false
	}
	if len(rows) == 0 {
		return "", false, false, true
	}
	return rows[0].SeatKey, rows[0].Raised == 1, true, true
}
