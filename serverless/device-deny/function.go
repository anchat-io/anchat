// device-deny — handler for `device.deny`.
//
// An active device turns a join request away. A wrong pick among the three
// codes denies too. Final for that device id: `DeviceStanding` answers
// "denied", the router refuses it everything but its own request and the
// recovery path, and the denied screen's only action is "Sign out".
//
// A request still pending OR past its window may be denied — a request D′
// that is still sitting there is visible and deniable, and denying
// is how the owner frees the one-open-request quota a seed holder is holding.
//
// The approver must be active in the head with a registered credential, and
// sign the denial with its own I_dev: the seed alone cannot turn the owner's
// new phone away.
//
// THE GATEWAY TURNS THE SESSION AWAY TOO. Under the namespace's
// device policy `function` the denied device holds a restricted session at the
// gateway; `deny_device` revokes it, its sockets and its tokens, and its key
// can never sign in again. The session is the one the request recorded
// (device_join_requests.session_*), asked AFTER the denial committed — and on
// our own retry of a denial that already stands, so a refusal at the gateway
// heals. The answer says both facts apart: the denial (`status`) and whether
// the gateway turned the session away (`gateway_denied`, with
// `gateway_held_pending` for a session that was never the gateway's to deny —
// an admitted one is refused by the gateway, and that is not a fault). A denial
// the gateway did not carry out leaves the device in a session that can reach
// only the functions open to pending devices, which refuse it: restricted, not
// admitted.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	DeviceID         string `json:"device_id"`
	ApproverDeviceID string `json:"approver_device_id"`
	CreatedAt        string `json:"created_at"`
	// I_dev(approver) over canonicalBytes(["anchat-join-deny-v4", suite, user_id,
	// device_id, created_at]).
	Sig string `json:"sig"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	sig, okSig := oh.DecodeB64(req.Sig, 64)
	if req.DeviceID == "" || req.ApproverDeviceID == "" || req.CreatedAt == "" || !okSig {
		oh.AckError("VALIDATION_FAILED", "device_id, approver_device_id, created_at and a 64-byte sig are required", false)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}

	chain, err := oh.LoadStoredChain(caller)
	if err != nil {
		oh.AckChainLoadError("device.deny: chain lookup failed", err)
		return
	}
	key, suite, _, standing, err := oh.ActiveDeviceKey(chain.Head, caller, req.ApproverDeviceID)
	if err != nil {
		oh.AckChainLoadError("device.deny: approver lookup failed", err)
		return
	}
	switch standing {
	case "expired":
		// A lapsed device answers for nobody.
		oh.AckReason("AUTH_FORBIDDEN", oh.ReasonSignerExpired, false, nil)
		return
	case "active":
	default:
		oh.AckReason("AUTH_FORBIDDEN", "approver_not_active", false, nil)
		return
	}
	if !oh.VerifyEd25519Strict(sig, oh.CanonicalBytes(oh.LabelJoinDeny, suite, caller, req.DeviceID, req.CreatedAt), key) {
		oh.AckReason("AUTH_FORBIDDEN", "signature_invalid", false, nil)
		return
	}

	r, err := oh.LoadJoinRequest(caller, req.DeviceID)
	if err != nil {
		oh.AckDBError("device.deny: lookup failed", err)
		return
	}
	switch {
	case r == nil:
		oh.AckReason("NOT_FOUND", "no_join_request", false, nil)
		return
	case r.Status == "denied":
		oh.AckOk(deniedAnswer(req.DeviceID, r, true))
		return
	case r.Status == "approved":
		// Too late: the device is in a roster. Removing it is a revocation.
		oh.AckReason("CONFLICT", "join_not_pending", false, map[string]interface{}{"status": r.Status})
		return
	case r.Status == "withdrawn":
		// The phone started a recovery and withdrew its request: the
		// way in the owner is looking at is the recovery, which recovery.cancel
		// answers. A denial is final for the device id and would end the very
		// phone the recovery is to admit.
		oh.AckReason("CONFLICT", "join_not_pending", false, map[string]interface{}{"status": r.Status})
		return
	}

	// The denial and its event in one commit, the event only if THIS denial
	// is what the row now says: a deny that loses
	// to an approval must never announce "denied" for an approved device.
	answeredAt := oh.NowIso()
	events := []oh.AccountEvent{{
		Type: "device.join_answered",
		Data: map[string]interface{}{"device_id": req.DeviceID, "status": "denied"},
		IDs:  map[string]string{"device_id": req.DeviceID, "status": "denied"},
	}}
	ours := `EXISTS (SELECT 1 FROM device_join_requests
	                  WHERE user_id = ? AND device_id = ? AND status = 'denied' AND answered_at = ?)`
	// A denied request admits nothing: the delivery keys it held for an
	// approval go with the status (migration 0204).
	ops := []oh.DBOp{oh.Exec(
		`UPDATE device_join_requests SET status = 'denied', answered_at = ?, `+oh.ClearHeldDeliveryKeys+`
		  WHERE user_id = ? AND device_id = ? AND status IN ('pending', 'expired')`,
		answeredAt, caller, req.DeviceID,
	)}
	ops = append(ops, oh.AccountEventsOps(caller, events, ours, caller, req.DeviceID, answeredAt)...)
	result, err := oh.DBTransaction(ops)
	if err != nil {
		oh.AckDBError("device.deny: write failed", err)
		return
	}
	if result.At(0).RowsAffected == 0 {
		// Answered between the read and the write: told apart.
		after, err := oh.LoadJoinRequest(caller, req.DeviceID)
		if err != nil {
			oh.AckDBError("device.deny: re-read failed", err)
			return
		}
		if after != nil && after.Status == "denied" {
			oh.AckOk(deniedAnswer(req.DeviceID, after, true))
			return
		}
		status := ""
		if after != nil {
			status = after.Status
		}
		oh.AckReason("CONFLICT", "join_not_pending", false, map[string]interface{}{"status": status})
		return
	}
	oh.WakeAccountEvents(caller, events, result.At(len(ops)-1))
	oh.AckOk(deniedAnswer(req.DeviceID, r, false))
}

// deniedAnswer turns the request's recorded gateway session away and answers
// with both facts: the denial stands, and what the gateway did about the
// session.
func deniedAnswer(deviceID string, r *oh.JoinRequest, deduped bool) map[string]interface{} {
	session := r.GatewaySession()
	answer := map[string]interface{}{
		"device_id":            deviceID,
		"status":               "denied",
		"gateway_held_pending": session.Pending,
		"gateway_denied":       session.Deny(),
	}
	if deduped {
		answer["deduped"] = true
	}
	return answer
}
