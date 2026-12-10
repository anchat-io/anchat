// group-call-remove — handler for the `group-call.remove` op.
//
// The host removes someone: the seat bound to this call cap must be joined and
// be the call's host seat (the seat of the person who placed the 1:1 call the
// group call grew from, named at the create); the target must be a joined seat
// of the call and not the caller's own. The target goes gone LEFT with
// `removed`, and the end rule runs in the same commit. A target already gone is
// answered the call as it stands. The removed seat can never be joined again.
//
// The right cannot be forged by a modified app: the cap is bound to its seat by
// the server, and the host seat is the create's.
//
// Refusals by name: SEAT_OP_NEEDS_CAP_SOCKET, VALIDATION_FAILED (a field;
// `target_seat_id` for the caller's own seat or one the call does not hold),
// SEAT_REFUSED (`seat`: not this cap's joined seat; `not_host`), CONFLICT
// (`call_not_live`; `target_not_joined`: a ring is not removed), RATE_LIMITED
// `call_cap_ops_budget`.
//
// Nothing names a person or a device. LOGGING: a failure names the step only.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	CallID       string           `json:"call_id"`
	SeatID       string           `json:"seat_id"`
	TargetSeatID string           `json:"target_seat_id"`
	Cap          *oh.CallCapGrant `json:"__cap"`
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
	if !oh.IsHex32(req.TargetSeatID) || req.TargetSeatID == req.SeatID {
		oh.AckReason("VALIDATION_FAILED", "target_seat_id", false, nil)
		return
	}
	oh.RunSeatCommit("group-call-remove",
		oh.GroupCallRemoveOps(req.CallID, req.SeatID, req.TargetSeatID, capID, oh.NowMillis()/1000))
}
