// device-join-challenge — handler for `device.join-challenge`.
//
// An approving device answers a join request with `nonce_A`, 256 random bits,
// signed with its own I_dev. Only then does the joining device reveal the
// nonce it committed to, and both compute the 6-digit code from the two.
//
// ONE nonce_A PER REQUEST. Setting it again with the same value is a retry;
// with a different one it is another device of the account answering the same
// request, and the second is refused ("join_challenged") — two approvers with
// two codes would be two codes on the joining phone's screen.
//
// The approver must be active in the head with a registered credential: the
// signature is checked under the key that credential holds (it must be a
// device already in the account's roster).
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	DeviceID         string `json:"device_id"`
	NonceA           string `json:"nonce_a"`
	ApproverDeviceID string `json:"approver_device_id"`
	CreatedAt        string `json:"created_at"`
	// I_dev(approver) over canonicalBytes(["anchat-join-challenge-v4", suite,
	// user_id, device_id, nonce_a, created_at]).
	Sig string `json:"sig"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	nonceA, okNonce := oh.DecodeB64(req.NonceA, 32)
	sig, okSig := oh.DecodeB64(req.Sig, 64)
	if req.DeviceID == "" || req.ApproverDeviceID == "" || req.CreatedAt == "" || !okNonce || !okSig {
		oh.AckError("VALIDATION_FAILED",
			"device_id, approver_device_id, created_at, a 32-byte nonce_a and a 64-byte sig are required", false)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}

	chain, err := oh.LoadStoredChain(caller)
	if err != nil {
		oh.AckChainLoadError("device.join-challenge: chain lookup failed", err)
		return
	}
	key, suite, _, standing, err := oh.ActiveDeviceKey(chain.Head, caller, req.ApproverDeviceID)
	if err != nil {
		oh.AckChainLoadError("device.join-challenge: approver lookup failed", err)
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
	signed := oh.CanonicalBytes(oh.LabelJoinChallenge, suite, caller, req.DeviceID, nonceA, req.CreatedAt)
	if !oh.VerifyEd25519Strict(sig, signed, key) {
		oh.AckReason("AUTH_FORBIDDEN", "signature_invalid", false, nil)
		return
	}

	// Stored and compared as the canonical encoding of the bytes.
	nonceB64 := oh.B64Encode(nonceA)
	r, err := oh.LoadJoinRequest(caller, req.DeviceID)
	if err != nil {
		oh.AckDBError("device.join-challenge: lookup failed", err)
		return
	}
	now := oh.NowMillis()
	if !answer(r, nonceB64, req.DeviceID, now) {
		return
	}

	// The nonce and its event in one commit: set only on a request still
	// pending, inside its window (judged by the database at the write), and
	// not yet challenged; the event only if THIS nonce
	// is the one the row now holds.
	events := []oh.AccountEvent{{
		Type: "device.join_challenged",
		Data: map[string]interface{}{"device_id": req.DeviceID},
		IDs:  map[string]string{"device_id": req.DeviceID},
	}}
	ours := `EXISTS (SELECT 1 FROM device_join_requests
	                  WHERE user_id = ? AND device_id = ? AND status = 'pending' AND nonce_a = ?)`
	ops := []oh.DBOp{oh.Exec(
		`UPDATE device_join_requests SET nonce_a = ?
		  WHERE user_id = ? AND device_id = ? AND status = 'pending' AND expires_at_ms > ? AND nonce_a IS NULL`,
		nonceB64, caller, req.DeviceID, now,
	)}
	ops = append(ops, oh.AccountEventsOps(caller, events, ours, caller, req.DeviceID, nonceB64)...)
	result, err := oh.DBTransaction(ops)
	if err != nil {
		oh.AckDBError("device.join-challenge: write failed", err)
		return
	}
	if result.At(0).RowsAffected == 0 {
		// The request moved between the read and the write. Read it again
		// and say how: another approver's nonce, an answer, or its window.
		after, err := oh.LoadJoinRequest(caller, req.DeviceID)
		if err != nil {
			oh.AckDBError("device.join-challenge: re-read failed", err)
			return
		}
		if answer(after, nonceB64, req.DeviceID, oh.NowMillis()) {
			// Open and unchallenged, yet the write changed nothing: nothing a
			// read can see explains it any more. Ask again.
			oh.AckReason("CONFLICT", "join_state_moved", true, nil)
		}
		return
	}
	oh.WakeAccountEvents(caller, events, result.At(len(ops)-1))
	oh.AckOk(map[string]interface{}{"device_id": req.DeviceID})
}

// answer answers a request that cannot take this nonce — missing, expired
// (`join_expired`), answered (`join_not_pending`), or already challenged:
// with this nonce, our own retry (ok, deduped); with another, another
// approver got there first (`join_challenged`). Reports whether the nonce may
// be written.
func answer(r *oh.JoinRequest, nonceB64, deviceID string, now int64) bool {
	if !oh.AckUnlessOpen(r, now) {
		return false
	}
	if r.NonceA != nil {
		if *r.NonceA == nonceB64 {
			oh.AckOk(map[string]interface{}{"device_id": deviceID, "deduped": true})
			return false
		}
		oh.AckReason("CONFLICT", "join_challenged", false, nil)
		return false
	}
	return true
}
