// device-join-reveal — handler for `device.join-reveal`.
//
// The joining device reveals `nonce_D`, the value its request committed to —
// only now, after the approver's `nonce_A` exists, so neither side can grind
// the 6-digit code both of them compute from the two.
//
// The server checks the reveal against the commit as a COURTESY: a mismatch
// is refused so the approver is not shown a request that can never verify. It
// proves nothing — the server is untrusted — and the approver recomputes
// the commit itself before it displays any code.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	DeviceID string `json:"device_id"`
	NonceD   string `json:"nonce_d"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	nonceD, ok := oh.DecodeB64(req.NonceD, 32)
	if req.DeviceID == "" || !ok {
		oh.AckError("VALIDATION_FAILED", "device_id and a 32-byte base64 nonce_d are required", false)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}

	// Stored and compared as the canonical encoding of the bytes.
	nonceB64 := oh.B64Encode(nonceD)
	r, err := oh.LoadJoinRequest(caller, req.DeviceID)
	if err != nil {
		oh.AckDBError("device.join-reveal: lookup failed", err)
		return
	}
	now := oh.NowMillis()
	if !answer(r, nonceB64, req.DeviceID, now) {
		return
	}

	cred, err := r.DecodedCredential()
	if err != nil {
		oh.AckChainLoadError("device.join-reveal", err)
		return
	}
	stored, ok := oh.DecodeB64(r.Commit, 32)
	if !ok {
		oh.AckChainLoadError("device.join-reveal", &oh.CorruptChainError{Msg: "stored commit is not 32 bytes"})
		return
	}
	if !oh.BytesEqual(oh.JoinCommit(caller, oh.CredentialHash(cred.DeviceCredential), nonceD), stored) {
		oh.AckReason("VALIDATION_FAILED", "commit_mismatch", false, nil)
		return
	}

	// The reveal and its event in one commit: stored only on a request still
	// pending, inside its window (judged by the database at the write),
	// challenged and not yet revealed — and the commit it
	// was checked against must still be the row's (a re-ask replaces it); the
	// event only if THIS nonce is the one the row now holds.
	events := []oh.AccountEvent{{
		Type: "device.join_revealed",
		Data: map[string]interface{}{"device_id": req.DeviceID},
		IDs:  map[string]string{"device_id": req.DeviceID},
	}}
	ours := `EXISTS (SELECT 1 FROM device_join_requests
	                  WHERE user_id = ? AND device_id = ? AND status = 'pending' AND nonce_d = ?)`
	ops := []oh.DBOp{oh.Exec(
		`UPDATE device_join_requests SET nonce_d = ?
		  WHERE user_id = ? AND device_id = ? AND status = 'pending' AND expires_at_ms > ?
		    AND commit_value = ? AND nonce_a IS NOT NULL AND nonce_d IS NULL`,
		nonceB64, caller, req.DeviceID, now, r.Commit,
	)}
	ops = append(ops, oh.AccountEventsOps(caller, events, ours, caller, req.DeviceID, nonceB64)...)
	result, err := oh.DBTransaction(ops)
	if err != nil {
		oh.AckDBError("device.join-reveal: write failed", err)
		return
	}
	if result.At(0).RowsAffected == 0 {
		// The request moved between the read and the write: say how.
		after, err := oh.LoadJoinRequest(caller, req.DeviceID)
		if err != nil {
			oh.AckDBError("device.join-reveal: re-read failed", err)
			return
		}
		if answer(after, nonceB64, req.DeviceID, oh.NowMillis()) {
			// Open, challenged and unrevealed, yet the write changed nothing:
			// the request was replaced by a re-ask. Reveal again for it.
			oh.AckReason("CONFLICT", "join_state_moved", true, nil)
		}
		return
	}
	oh.WakeAccountEvents(caller, events, result.At(len(ops)-1))
	oh.AckOk(map[string]interface{}{"device_id": req.DeviceID})
}

// answer answers a request that cannot take this reveal — missing, expired
// (`join_expired`), answered (`join_not_pending`), not challenged yet
// (`not_challenged`), or already revealed: with this nonce, our own retry
// (ok, deduped); with another, `join_revealed`. Reports whether the reveal
// may be written.
func answer(r *oh.JoinRequest, nonceB64, deviceID string, now int64) bool {
	if !oh.AckUnlessOpen(r, now) {
		return false
	}
	if r.NonceA == nil {
		// Revealing before the approver's nonce exists would let a hostile
		// server learn nonce_D first and choose its own to match.
		oh.AckReason("CONFLICT", "not_challenged", false, nil)
		return false
	}
	if r.NonceD != nil {
		if *r.NonceD == nonceB64 {
			oh.AckOk(map[string]interface{}{"device_id": deviceID, "deduped": true})
			return false
		}
		oh.AckReason("CONFLICT", "join_revealed", false, nil)
		return false
	}
	return true
}
