// group-call-add — handler for the `group-call.add` op.
//
// A party adds people to a live group call: after the veto round (on the
// devices), its device draws a seat and a secret for each invitee and sends
// this on the call cap its own seat is bound to. The seat must be joined and
// bound to this cap; the seats not gone, with the new ones, stay within four.
// The adder then rings each invitee through its door with its seat and secret.
//
// Refusals by name: SEAT_OP_NEEDS_CAP_SOCKET, VALIDATION_FAILED (a field;
// `seat_id_taken`), SEAT_REFUSED (not this cap's joined seat: one name),
// GROUP_CALL_FULL, CONFLICT `call_not_live` (with the call's state),
// RATE_LIMITED `call_cap_ops_budget`.
//
// Nothing names a person or a device. LOGGING: a failure names the step only.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	CallID string                `json:"call_id"`
	SeatID string                `json:"seat_id"`
	New    []oh.GroupCallNewSeat `json:"new"`
	Cap    *oh.CallCapGrant      `json:"__cap"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	capID, ok := oh.SeatOpCapID(req.Cap)
	if !ok {
		return
	}
	if !oh.AckUnlessSeatShape(req.CallID, req.SeatID) {
		return
	}
	if reason, ok := oh.ValidNewSeats(req.New, oh.GroupCallMaxSeats-1, req.SeatID); !ok {
		if reason == "group_call_full" {
			oh.AckReason("GROUP_CALL_FULL", reason, false, nil)
		} else {
			oh.AckReason("VALIDATION_FAILED", "new", false, nil)
		}
		return
	}
	oh.RunSeatCommit("group-call-add", oh.GroupCallAddOps(req.CallID, req.SeatID, req.New, capID, oh.NowMillis()/1000))
}
