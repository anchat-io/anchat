// group-call-decline — handler for the `group-call.decline` op.
//
// The invitee's device declines its ringing seat with the seat's secret, on
// any call cap (a decline must go even from a cap too short to join
// on): the seat goes DECLINED and the end rule runs in the same commit. A seat
// no longer ringing, or a call ended, is answered the call as it stands.
//
// Refusals by name: SEAT_OP_NEEDS_CAP_SOCKET, VALIDATION_FAILED (a field),
// SEAT_REFUSED (an unknown seat or a wrong secret: one name), RATE_LIMITED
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
	Secret string           `json:"secret"`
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
	hash, ok := oh.SeatSecretHash(req.Secret)
	if !ok {
		oh.AckReason("VALIDATION_FAILED", "secret", false, nil)
		return
	}
	oh.RunSeatCommit("group-call-decline", oh.GroupCallDeclineOps(req.CallID, req.SeatID, hash, capID, oh.NowMillis()/1000))
}
