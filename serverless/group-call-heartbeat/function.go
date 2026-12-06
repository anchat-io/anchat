// group-call-heartbeat — handler for the `group-call.heartbeat` op.
//
// Every party beats every 15 s on the call cap its seat is bound to; a seat
// silent for 90 s goes SILENT at the reaper. The answer is the call's STATE —
// its version, whether it ended and why, every seat's state and join_seq —
// which the device reconciles from: a seat that went gone, or a version it has
// not seen, starts a `group.roster` exchange between the parties. The beat
// itself is not a change of the call: no version.
//
// Refusals by name: SEAT_OP_NEEDS_CAP_SOCKET, VALIDATION_FAILED (a field),
// SEAT_REFUSED (not this cap's seat: one name), CONFLICT `call_not_live` (with
// the call's state: the end and its reason), RATE_LIMITED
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
	oh.RunSeatCommit("group-call-heartbeat", oh.GroupCallHeartbeatOps(req.CallID, req.SeatID, capID, oh.NowMillis()/1000))
}
