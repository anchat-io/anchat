// space-leave — handler for the `space.leave` op.
//
// Frees one of the caller's seats. The Space goes on — unless the caller is its
// host and no device of theirs holds a seat any more: the host leaving ends it
// for everyone. Once no seat of the caller's is
// held, the SFU lets them go from the room (SettleRoom): an admission is the
// person's, so a device leaving while another still sits there keeps it. A
// release the SFU did not take is owed, and space-reap tries it again; the
// answer says so (`released: false`).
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
	// A seat is freed by the device that holds it, through its own session:
	// named by another, a removed phone or a script with the seed would free
	// (and, the host's, end) a seat it does not hold (oh.RequireActiveDevice).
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
	mine, ok := oh.SeatOf(s.SpaceID, caller, req.DeviceID)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read this device's seat", true)
		return
	}
	applied := false
	if mine.Held {
		var err error
		if applied, err = oh.LeaveSeat(s, caller, mine.SeatKey, "LEFT"); err != nil {
			oh.AckDBError("space-leave: commit failed", err)
			return
		}
	}
	// The host leaving ends it for everyone — once none of the host's devices
	// holds a seat. Asked on a retry too (the seat already free), so a leave
	// whose end did not land ends it when sent again; space-reap ends it in
	// any case within a minute.
	ended := false
	if caller == s.HostUserID {
		var err error
		if ended, err = oh.EndIfHostGone(s); err != nil {
			oh.AckDBError("space-leave: ending the Space failed", err)
			return
		}
	}
	released := true
	if err := oh.SettleRoom(s, caller); err != nil {
		oh.LogError("space-leave: " + err.Error())
		released = false
	}
	// Not applied: the seat was already free — a retry, or reaped first.
	oh.AckOk(map[string]interface{}{
		"space_id": s.SpaceID,
		"left":     true,
		"deduped":  !applied,
		"ended":    ended,
		"released": released,
	})
}
