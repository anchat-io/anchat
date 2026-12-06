// space-heartbeat — handler for the `space.heartbeat` op.
//
// A device in a Space says so every 30 s; space-reap frees the seat of one
// that has been silent for 90 s (the app killed, the phone off). It stands in
// for the SFU telling the namespace who is in the room and
// goes away when that ships. No event: nothing changed for anyone else.
//
// Only a member of the group keeps a seat alive; the answer says whether the
// device still holds its seat, so one that lost it (reaped, removed, out of the
// group, or the Space ended) finds out and leaves the room.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	SpaceID  string `json:"space_id"`
	DeviceID string `json:"device_id"`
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
	// A sign of life is the seated device's own, through its own session: given
	// for another, a removed phone would keep a seat from being reaped
	// (oh.RequireActiveDevice).
	if !oh.RequireActiveDevice(caller, req.DeviceID) {
		return
	}
	s, found, ok := oh.LoadSpace(req.SpaceID)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read the Space", true)
		return
	}
	if !found || s.Live == 0 {
		oh.AckOk(map[string]interface{}{"seated": false})
		return
	}
	role, ok := oh.GroupRole(s.ConversationID, caller)
	if !ok {
		// Not "seated: false" — that would send the device out of the room.
		oh.AckError("STORAGE_ERROR", "could not read group membership", true)
		return
	}
	if role == "" {
		oh.AckOk(map[string]interface{}{"seated": false})
		return
	}
	n, err := oh.DBExecuteV2(
		`UPDATE space_participants SET last_seen_at = `+oh.NowSQL+`
		 WHERE space_id = ? AND user_id = ? AND device_id = ? AND left_at IS NULL`,
		[]interface{}{s.SpaceID, caller, req.DeviceID},
	)
	if err != nil {
		oh.AckDBError("space-heartbeat: update failed", err)
		return
	}
	oh.AckOk(map[string]interface{}{"seated": n > 0})
}
