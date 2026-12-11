// group-call-leave — handler for the `group-call.leave` op.
//
// A party hangs up: its seat, bound to this call cap, goes LEFT and the end
// rule runs in the same commit (nobody joined, or one joined and nobody
// ringing, or one joined once someone who was in the call has left, ends the
// call: with only two joined, either one leaving ends it for everyone). A seat
// already gone, or a call ended, is answered the call as it stands.
//
// Refusals by name: SEAT_OP_NEEDS_CAP_SOCKET, VALIDATION_FAILED (a field),
// SEAT_REFUSED (not this cap's seat: one name), RATE_LIMITED
// `call_cap_ops_budget`.
//
// Nothing names a person or a device. LOGGING: a failure names the step only.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	CallID string           `json:"call_id"`
	SeatID string           `json:"seat_id"`
	Cap    *oh.CallCapGrant `json:"__cap"`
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
	oh.RunSeatCommit("group-call-leave", oh.GroupCallLeaveOps(req.CallID, req.SeatID, capID, oh.NowMillis()/1000))
}
