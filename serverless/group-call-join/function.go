// group-call-join — handler for the `group-call.join` op.
//
// The invitee's device that accepts the ring joins its seat with the seat's
// secret, on a fresh call cap: the seat becomes joined, bound to this cap,
// with join_seq the call's max + 1 (the later joiner offers to each joined
// party). One device per seat: a sibling device of the same person that joins
// second is SEAT_TAKEN ("answered on another device"). The same seat joins
// again — on the cap it is bound to (a new socket), or on another cap once its
// last beat is more than 20 s old (an app restart) — and a seat gone SILENT
// comes back while the call has room.
//
// Refusals by name: SEAT_OP_NEEDS_CAP_SOCKET, VALIDATION_FAILED (a field;
// `call_cap_expiring` for a cap with less than 13 h left), SEAT_REFUSED (an
// unknown seat or a wrong secret: one name), SEAT_TAKEN, GROUP_CALL_FULL,
// CONFLICT (`call_not_live`, `seat_gone`, with the call's state;
// `call_cap_used`: a cap serves one call), RATE_LIMITED `call_cap_ops_budget`.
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
	nowS := oh.NowMillis() / 1000
	if !oh.AckUnlessCallCapLasts(*req.Cap, nowS) {
		return
	}
	oh.RunSeatCommit("group-call-join", oh.GroupCallJoinOps(req.CallID, req.SeatID, hash, capID, nowS))
}
