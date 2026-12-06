// recovery-cancel — handler for `recovery.cancel`.
//
// Any device active in the head can stop a pending recovery during its 24
// hours. It signs, with its own I_dev, the hash of the exact roster it is
// cancelling (`anchat-recovery-cancel-v4`) — R authorizes roster changes and
// nothing else, so a recovery can never cancel a cancel, and the seed alone
// cannot sign one: a seed holder cannot silence the owner's devices.
//
// Step-up authentication happens on the device before it signs.
//
// THE GATEWAY TURNS THE RECOVERING SESSION AWAY TOO. A recovery
// that an owner's device refused was started by a session the gateway holds
// restricted (namespace device policy `function`); `deny_device` revokes it,
// its sockets and its tokens, and its key can never sign in again — the seed
// holder who started it does not keep a session at the gateway beside the
// account's devices. It is asked AFTER the cancel committed, for the session
// the recovery recorded when it started, and again on our own retry of a cancel
// that stands. The answer keeps the two facts apart: `cancelled`, and
// `gateway_denied` (with `gateway_held_pending` for a session the gateway never
// held restricted — an admitted one is refused by the gateway, and that is not
// a fault).
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	ApproverDeviceID string `json:"approver_device_id"`
	CreatedAt        string `json:"created_at"`
	// I_dev over canonicalBytes(["anchat-recovery-cancel-v4", suite, user_id,
	// pending_roster_hash, created_at]).
	Sig string `json:"sig"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	sig, okSig := oh.DecodeB64(req.Sig, 64)
	if req.ApproverDeviceID == "" || req.CreatedAt == "" || !okSig {
		oh.AckError("VALIDATION_FAILED", "approver_device_id, created_at and a 64-byte sig are required", false)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}

	chain, err := oh.LoadStoredChain(caller)
	if err != nil {
		oh.AckChainLoadError("recovery.cancel: chain lookup failed", err)
		return
	}
	key, suite, registeredAtMs, standing, err := oh.ActiveDeviceKey(chain.Head, caller, req.ApproverDeviceID)
	if err != nil {
		oh.AckChainLoadError("recovery.cancel: canceller lookup failed", err)
		return
	}
	switch standing {
	case "expired":
		// A device unused past its window may not cancel its owner's recovery: it is exactly the forgotten, possibly stolen, phone a
		// recovery may be about.
		oh.AckReason("AUTH_FORBIDDEN", oh.ReasonSignerExpired, false, nil)
		return
	case "active":
	default:
		oh.AckReason("AUTH_FORBIDDEN", "canceller_not_active", false, nil)
		return
	}

	p, err := oh.LoadPendingRecovery(caller)
	if err != nil {
		oh.AckDBError("recovery.cancel: lookup failed", err)
		return
	}
	if p == nil {
		oh.AckReason("NOT_FOUND", "no_recovery", false, nil)
		return
	}
	// A cancel counts only from a device that was a device of the account
	// BEFORE the recovery began.
	if registeredAtMs > p.RequestedAtMs {
		oh.AckReason("AUTH_FORBIDDEN", "canceller_joined_after_recovery", false, nil)
		return
	}
	hash, ok := oh.DecodeB64(p.PendingHash, 32)
	if !ok {
		oh.AckChainLoadError("recovery.cancel", &oh.CorruptChainError{Msg: "stored pending_hash is not 32 bytes"})
		return
	}
	if !oh.VerifyEd25519Strict(sig, oh.CanonicalBytes(oh.LabelRecoveryCancel, suite, caller, hash, req.CreatedAt), key) {
		oh.AckReason("AUTH_FORBIDDEN", "signature_invalid", false, nil)
		return
	}
	if p.CompletedAtMs != nil {
		oh.AckReason("CONFLICT", "recovery_completed", false, nil)
		return
	}
	if p.CancelledAtMs != nil {
		oh.AckOk(cancelledAnswer(p, true))
		return
	}

	// The cancel and its event in one commit, the event only if THIS cancel
	// is the one that closed the recovery.
	cancelledAt := oh.NowMillis()
	events := []oh.AccountEvent{{
		Type: "recovery.cancelled",
		Data: map[string]interface{}{"device_id": p.DeviceID},
		IDs:  map[string]string{"device_id": p.DeviceID},
	}}
	ours := `EXISTS (SELECT 1 FROM pending_recoveries
	                  WHERE user_id = ? AND pending_hash = ? AND cancelled_at_ms = ? AND cancelled_by = ?)`
	// A cancelled recovery admits nothing: the delivery keys it held for the
	// completion go with it (migration 0204).
	ops := []oh.DBOp{oh.Exec(
		`UPDATE pending_recoveries SET cancelled_at_ms = ?, cancelled_by = ?, `+oh.ClearHeldDeliveryKeys+`
		  WHERE user_id = ? AND pending_hash = ? AND cancelled_at_ms IS NULL AND completed_at_ms IS NULL`,
		cancelledAt, req.ApproverDeviceID, caller, p.PendingHash,
	)}
	ops = append(ops, oh.AccountEventsOps(caller, events, ours, caller, p.PendingHash, cancelledAt, req.ApproverDeviceID)...)
	result, err := oh.DBTransaction(ops)
	if err != nil {
		oh.AckDBError("recovery.cancel: write failed", err)
		return
	}
	if result.At(0).RowsAffected == 0 {
		// Completed, cancelled or replaced between the read and the write.
		after, err := oh.LoadPendingRecovery(caller)
		if err != nil {
			oh.AckDBError("recovery.cancel: re-read failed", err)
			return
		}
		if after != nil && after.PendingHash == p.PendingHash && after.CancelledAtMs != nil {
			oh.AckOk(cancelledAnswer(after, true))
			return
		}
		if after != nil && after.PendingHash != p.PendingHash {
			// Closed and replaced by a new recovery meanwhile: the signature
			// covers the old one's hash, so the new one needs its own cancel.
			oh.AckReason("CONFLICT", "recovery_replaced", false, nil)
			return
		}
		oh.AckReason("CONFLICT", "recovery_completed", false, nil)
		return
	}
	oh.WakeAccountEvents(caller, events, result.At(len(ops)-1))
	// No security push: a cancel is the owner stopping a threat, not
	// one. `recovery.cancelled` reaches every device of the account by sync, and
	// the recovering device learns it from recovery.complete's CONFLICT.
	oh.AckOk(cancelledAnswer(p, false))
}

// cancelledAnswer turns the recovery's recorded gateway session away and
// answers with both facts: the recovery is cancelled, and what the gateway did
// about the session that started it.
func cancelledAnswer(p *oh.PendingRecovery, deduped bool) map[string]interface{} {
	session := p.GatewaySession()
	answer := map[string]interface{}{
		"device_id":            p.DeviceID,
		"cancelled":            true,
		"gateway_held_pending": session.Pending,
		"gateway_denied":       session.Deny(),
	}
	if deduped {
		answer["stale"] = p.Stale()
		answer["deduped"] = true
	}
	return answer
}
