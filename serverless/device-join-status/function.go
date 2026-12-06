// device-join-status — handler for `device.join-status`.
//
// The joining device polls its own request: whether it is still waiting,
// whether an approver has answered with its nonce (so the device can reveal
// its own and show the code), and when it runs out.
//
// "expired" is reported for a pending request past its window, although the
// row still says pending: "still waiting" and "must ask again" are two facts,
// and the device acts differently on each. Server clock.
//
// AN APPROVED ANSWER IS GIVEN ONLY ONCE THE GATEWAY HAS ADMITTED THE SESSION. This is how the new device learns it is in, and the next thing
// it does is refresh its session and use the account: the roster that lists it
// is committed before the approver's own `approve_device` returns, so a poll
// could otherwise see "approved" while its session was still restricted. The
// poll therefore asks the gateway itself — for the session the request recorded,
// and only when that is the session asking (the request's device id is stated
// by the client; the session is the gateway's word). The call is idempotent,
// so it is also what heals an approver whose own call failed. Anyone else's
// poll of the same request is told its status and admitted to nothing.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	DeviceID string `json:"device_id"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.DeviceID == "" {
		oh.AckError("VALIDATION_FAILED", "device_id is required", false)
		return
	}
	caller := oh.JwtSubjectUserID()
	if caller == "" {
		oh.AckError("AUTH_REQUIRED", "missing or invalid auth", false)
		return
	}

	r, err := oh.LoadJoinRequest(caller, req.DeviceID)
	if err != nil {
		oh.AckDBError("device.join-status: lookup failed", err)
		return
	}
	if r == nil {
		oh.AckReason("NOT_FOUND", "no_join_request", false, nil)
		return
	}
	status := r.ReportedStatus(oh.NowMillis())
	admitted := false
	if status == "approved" && r.GatewaySession().IsCaller() {
		session := r.GatewaySession()
		if !session.Admit() {
			oh.AckGatewayAdmissionRefused()
			return
		}
		admitted = session.Pending
	}
	oh.AckOk(map[string]interface{}{
		"status":           status,
		"nonce_a":          r.NonceA,
		"expires_at_ms":    r.ExpiresAtMs,
		"revealed":         r.NonceD != nil,
		"gateway_approved": admitted,
	})
}
