// group-call-create — handler for the `group-call.create` op.
//
// A live 1:1 call becomes a group call when one of its parties adds someone:
// the adder's device, after the veto round (on the devices), draws the
// call id, a seat and a secret for itself and for each other party — the 1:1
// peer among them — and sends this on one of its call caps. The commit writes
// the call (its origin tag, so the 1:1 call is escalated once), the adder's
// seat joined and bound to this cap (join_seq 1), and the others ringing; the
// adder then rings each invitee through its door with its seat and secret.
//
// The create may name the call's host seat (`host_seat_id`): the seat of the
// person who placed the 1:1 call, the only one that may remove someone
// (`group-call.remove`). It must be the adder's own seat or one it draws
// (VALIDATION_FAILED `host_seat_id` otherwise). None named: nobody may remove.
//
// A retry of the same create (its answer lost) changes nothing and is answered
// the call. The other party escalating the same 1:1 call at the same moment
// loses: CONFLICT `origin_call_escalated` with the winner's call id, and its
// device adds to that call instead.
//
// Refusals by name: SEAT_OP_NEEDS_CAP_SOCKET (no call cap), VALIDATION_FAILED
// (a field; `call_cap_expiring` for a cap with less than 13 h left),
// GROUP_CALL_FULL (more than four seats), CONFLICT (`origin_call_escalated`,
// `call_id_taken`, `call_cap_used`: a cap serves one call), RATE_LIMITED
// `call_cap_ops_budget`.
//
// Nothing names a person or a device. LOGGING: a failure names the step only.
package main

import (
	oh "anchat/serverless/oramahost"
)

// request: the create's fields and the socket's grant. Not an embedded
// oh.GroupCallCreateRequest: TinyGo's reflect is a subset, and an
// embedded struct is reflection this function does not need.
type request struct {
	CallID    string `json:"call_id"`
	OriginTag string `json:"origin_tag"`
	Media     string `json:"media"`
	Mine      struct {
		SeatID string `json:"seat_id"`
		Secret string `json:"secret"`
	} `json:"mine"`
	Seats      []oh.GroupCallNewSeat `json:"seats"`
	HostSeatID string                `json:"host_seat_id"`
	Cap        *oh.CallCapGrant      `json:"__cap"`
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
	if !oh.AckUnlessSeatShape(req.CallID, req.Mine.SeatID) {
		return
	}
	if !oh.IsHex64(req.OriginTag) {
		oh.AckReason("VALIDATION_FAILED", "origin_tag", false, nil)
		return
	}
	if req.Media != "AUDIO" && req.Media != "VIDEO" {
		oh.AckReason("VALIDATION_FAILED", "media", false, nil)
		return
	}
	mineHash, ok := oh.SeatSecretHash(req.Mine.Secret)
	if !ok {
		oh.AckReason("VALIDATION_FAILED", "secret", false, nil)
		return
	}
	if reason, ok := oh.ValidNewSeats(req.Seats, oh.GroupCallMaxSeats-1, req.Mine.SeatID); !ok {
		if reason == "group_call_full" {
			oh.AckReason("GROUP_CALL_FULL", reason, false, nil)
		} else {
			oh.AckReason("VALIDATION_FAILED", reason, false, nil)
		}
		return
	}
	// MUTATION: any host taken — the right to remove handed to a seat nobody in the call holds.
	if !oh.ValidHostSeat(req.HostSeatID, req.Mine.SeatID, req.Seats) {
		oh.AckReason("VALIDATION_FAILED", "host_seat_id", false, nil)
		return
	}
	nowS := oh.NowMillis() / 1000
	if !oh.AckUnlessCallCapLasts(*req.Cap, nowS) {
		return
	}
	var create oh.GroupCallCreateRequest
	create.CallID, create.OriginTag, create.Media = req.CallID, req.OriginTag, req.Media
	create.Mine.SeatID, create.Mine.Secret = req.Mine.SeatID, req.Mine.Secret
	create.Seats = req.Seats
	create.HostSeatID = req.HostSeatID
	oh.RunSeatCommit("group-call-create", oh.GroupCallCreateOps(create, mineHash, capID, nowS))
}
