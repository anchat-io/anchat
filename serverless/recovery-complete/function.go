// recovery-complete — handler for `recovery.complete`.
//
// After 24 hours of server time without a cancel, the held recovery roster is
// stored like any other link: the new device's credential is registered, and
// every device it revokes is purged exactly as a revocation purges it
// (oh.RevokePurgeOps, shared with device-revoke).
//
// IT MUST STILL EXTEND THE CURRENT HEAD. The roster was signed against the
// head as it was when the recovery started. If an owner's device changed the
// roster since — revoked something, refreshed the expiry — the held link no
// longer extends the chain, and storing it would fork it. That recovery is
// STALE: refused, and started again against the new head (which alerts every
// device again, and waits another 24 hours).
//
// Four answers the recovering device tells apart: nothing pending
// (NOT_FOUND), cancelled, not yet due, stale.
//
// THE GATEWAY ADMITS THE RECOVERING DEVICE'S SESSION HERE, AFTER THE ROSTER. Under the namespace's device policy `function` the recovering
// phone is in a restricted session at the gateway, and an account whose
// devices are all gone has no device left to approve it: this completion — the
// 24 hours served, no device of the account having cancelled, the roster R and
// I_acct signed — is AnChat's own proof, and `approve_device` follows it, with
// no operator involved. It admits the session the RECOVERY recorded when it
// started (pending_recoveries.session_*), never the caller's: this function
// may be called by any session of the account's seed, and the admission is not
// the caller's to take. Our own retry admits again, which is how a refusal
// after the commit heals; recovery.status does the same from the device's side.
//
// THE SAME COMMIT WRITES THE NEW DEVICE'S SESSION BINDING (migration 0163),
// from the proof recovery.start held: its I_dev and its
// session's hardware key over (user, device, did). A device admitted here and
// removed before it ever bound has its session on file, proved, for the account
// to end at the gateway.
package main

import (
	oh "anchat/serverless/oramahost"
)

func main() {
	var req struct{}
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}

	p, err := oh.LoadPendingRecovery(caller)
	if err != nil {
		oh.AckDBError("recovery.complete: lookup failed", err)
		return
	}
	if p == nil {
		oh.AckReason("NOT_FOUND", "no_recovery", false, nil)
		return
	}
	if p.Stale() {
		// Closed as stale by an earlier attempt: the held roster can never
		// extend the chain. A new recovery.start replaces it.
		oh.AckReason("CONFLICT", "recovery_stale", false, nil)
		return
	}
	if p.CancelledAtMs != nil {
		oh.AckReason("CONFLICT", "recovery_cancelled", false, nil)
		return
	}
	link, err := p.Link()
	if err != nil {
		oh.AckChainLoadError("recovery.complete", err)
		return
	}
	if oh.B64Encode(oh.RosterLinkHash(link)) != p.PendingHash {
		oh.AckChainLoadError("recovery.complete", &oh.CorruptChainError{Msg: "the held roster does not hash to its pending_hash"})
		return
	}
	now := oh.NowMillis()
	if p.CompletedAtMs == nil && now < p.ExecuteAfterMs {
		oh.AckReason("CONFLICT", "recovery_not_due", false, map[string]interface{}{"execute_after_ms": p.ExecuteAfterMs})
		return
	}

	chain, err := oh.LoadStoredChain(caller)
	if err != nil {
		oh.AckChainLoadError("recovery.complete: chain lookup failed", err)
		return
	}
	if chain.Head == nil || chain.AccountPublicKey == nil {
		oh.AckChainLoadError("recovery.complete", &oh.CorruptChainError{Msg: "a recovery is held for an account with no stored chain"})
		return
	}
	// Every revocation the stored chain made is recorded and purged first,
	// whatever happens next (oh.HealRevocations) — which is also what finishes
	// the purges of our own earlier, completed attempt.
	if err := oh.HealRevocations(caller, &chain); err != nil {
		oh.AckDBError("recovery.complete: purge failed", err)
		return
	}
	announce, ok := oh.RosterAnnouncementFor(caller)
	if !ok {
		oh.AckError("STORAGE_ERROR", "contact lookup failed", true)
		return
	}

	if p.CompletedAtMs != nil {
		// OUR OWN RETRY: the roster, the credential and the completion
		// committed together. What came after — the purges (run by the heal
		// above), the contacts' announcement — may not have happened, and is
		// repeated.
		session := p.GatewaySession()
		if !session.Admit() {
			oh.AckGatewayAdmissionRefused()
			return
		}
		report, err := oh.FinishRoster(caller, &chain, link, announce)
		if err != nil {
			oh.AckDBError("recovery.complete: purge failed", err)
			return
		}
		oh.AckOk(report.AckFields(map[string]interface{}{
			"roster_version": link.RosterVersion, "device_id": p.DeviceID, "deduped": true,
			"gateway_approved": session.Pending,
		}))
		return
	}

	step := oh.ExtendChain(chain.Head, link, chain.AccountPublicKey)
	if step.Kind != oh.StepExtended {
		reason := step.Reason
		if reason == "" {
			reason = step.Kind
		}
		// A roster that filled while the recovery waited (other devices were
		// approved in the 24 hours) can no longer take this device: the recovery
		// is closed like a stale one, so the owner can start again once a device
		// is removed, but the answer says the limit, not "stale".
		closeStale(caller, p, map[string]interface{}{"head_version": chain.HeadVersion(), "rule": reason},
			reason == oh.RefuseDeviceLimit)
		return
	}

	credBytes, ok := oh.DecodeB64(p.Credential, -1)
	if !ok {
		oh.AckChainLoadError("recovery.complete", &oh.CorruptChainError{Msg: "held credential is not base64"})
		return
	}
	cred, err := oh.DecodeCredential(credBytes)
	if err != nil {
		oh.AckChainLoadError("recovery.complete", &oh.CorruptChainError{Msg: "held credential: " + err.Error()})
		return
	}
	if cred.UserID != caller || cred.DeviceID != p.DeviceID ||
		!oh.VerifyCredentialSignature(cred, chain.AccountPublicKey) ||
		!oh.AddsOnly(chain.Head.Roster, link, cred.DeviceID, cred.DeviceCredential) {
		oh.AckChainLoadError("recovery.complete", &oh.CorruptChainError{Msg: "the held credential does not match the held roster"})
		return
	}

	// The proof recovery.start held that the session is the device's. One on
	// file without it predates migration 0163, which closed every one.
	if p.BindingSig == "" || p.SessionKeySig == "" || p.SessionKeyJwk == "" || p.SessionDeviceID == "" {
		oh.AckChainLoadError("recovery.complete", &oh.CorruptChainError{Msg: "an open recovery carries no session binding proof"})
		return
	}
	// The delivery keys recovery.start held, judged against the credential
	// about to be registered as a genesis judges its own: the device is
	// never registered without the keys its credential commits to, or every
	// bundle of it would be refused and no session to it could be made.
	deliveryKeys, reason := p.HeldDeliveryKeys(cred.DeviceCredential)
	if reason != "" {
		oh.AckReason("VALIDATION_FAILED", reason, false, nil)
		return
	}

	// One commit: the roster (only while the recovery is still open — a
	// cancel that lands first wins), the new device's credential and the
	// completion (only if this roster is the one that landed), and the
	// account-topic events (only then too).
	ours, oursArgs := oh.RosterRowIsOurs(caller, link)
	landed, _, err := oh.CommitRoster(oh.RosterCommit{
		UserID: caller, Link: link, Blob: p.RosterBlob,
		Guard: oh.RecoveryOpen, GuardArgs: []interface{}{caller, p.PendingHash},
		With: append([]oh.DBOp{
			// The credential with the delivery keys it commits to; the
			// recovery row lets go of its copy in the same commit.
			oh.CredentialRowOp(caller, cred, deliveryKeys, "", link),
			oh.Exec(
				`UPDATE pending_recoveries SET completed_at_ms = ?, `+oh.ClearHeldDeliveryKeys+`
				  WHERE user_id = ? AND pending_hash = ? AND cancelled_at_ms IS NULL AND completed_at_ms IS NULL
				    AND `+ours,
				append([]interface{}{now, caller, p.PendingHash}, oursArgs...)...,
			),
		}, oh.AdmissionBindingOps(caller, p.DeviceID, p.SessionDeviceID, p.BindingProof(), ours, oursArgs)...),
		Events: []oh.AccountEvent{{
			Type: "recovery.completed",
			Data: map[string]interface{}{"device_id": p.DeviceID},
			IDs:  map[string]string{"device_id": p.DeviceID},
		}},
	})
	if err != nil {
		oh.AckDBError("recovery.complete: write failed", err)
		return
	}
	if !landed {
		// Nothing landed: cancelled meanwhile, or another link took the
		// version. Told apart.
		after, err := oh.LoadPendingRecovery(caller)
		if err != nil {
			oh.AckDBError("recovery.complete: re-read failed", err)
			return
		}
		if after != nil && after.CancelledAtMs != nil {
			if after.Stale() {
				oh.AckReason("CONFLICT", "recovery_stale", false, nil)
				return
			}
			oh.AckReason("CONFLICT", "recovery_cancelled", false, nil)
			return
		}
		// The head moved under us: the held roster can never extend it now.
		closeStale(caller, p, map[string]interface{}{"rule": "roster_version_taken"}, false)
		return
	}

	// The roster is stored: the gateway admits the session the recovery was
	// started through (see the top of this file).
	session := p.GatewaySession()
	if !session.Admit() {
		oh.AckGatewayAdmissionRefused()
		return
	}

	// Every device the recovery revokes stops now, everywhere — the same
	// purges a revocation runs, after the roster (see oh.PurgeRevokedDevices)
	// — and then the contacts hear.
	report, err := oh.FinishRoster(caller, &chain, link, announce)
	if err != nil {
		oh.AckDBError("recovery.complete: purge failed", err)
		return
	}
	oh.AckOk(report.AckFields(map[string]interface{}{
		"roster_version":   link.RosterVersion,
		"device_id":        p.DeviceID,
		"gateway_approved": session.Pending,
	}))
}

// closeStale answers a held recovery that no longer extends the chain — and
// CLOSES it, in the same step. Left open, it was
// the one open recovery recovery.start refuses to replace, and it could never
// complete: the owner could never recover again. Closed as cancelled by
// "stale", every device of the account is told, and recovery.status reports
// it `stale`.
func closeStale(caller string, p *oh.PendingRecovery, details map[string]interface{}, deviceLimit bool) {
	closedAt := oh.NowMillis()
	closed := `EXISTS (SELECT 1 FROM pending_recoveries
	                    WHERE user_id = ? AND pending_hash = ? AND cancelled_at_ms = ? AND cancelled_by = ?)`
	closedArgs := []interface{}{caller, p.PendingHash, closedAt, oh.RecoveryClosedStale}
	events := []oh.AccountEvent{{
		Type: "recovery.cancelled",
		Data: map[string]interface{}{"device_id": p.DeviceID, "stale": true},
		IDs:  map[string]string{"device_id": p.DeviceID},
	}}
	// Closed, it will admit nothing: its held delivery keys go with it.
	ops := []oh.DBOp{oh.Exec(
		`UPDATE pending_recoveries SET cancelled_at_ms = ?, cancelled_by = ?, `+oh.ClearHeldDeliveryKeys+`
		  WHERE user_id = ? AND pending_hash = ? AND cancelled_at_ms IS NULL AND completed_at_ms IS NULL`,
		closedAt, oh.RecoveryClosedStale, caller, p.PendingHash,
	)}
	ops = append(ops, oh.AccountEventsOps(caller, events, closed, closedArgs...)...)
	result, err := oh.DBTransaction(ops)
	if err != nil {
		// The answer is still "stale"; the row stays open until a retry closes
		// it, so the failure is surfaced for that retry rather than hidden.
		oh.AckDBError("recovery.complete: closing the stale recovery failed", err)
		return
	}
	if result.At(0).RowsAffected == 1 {
		oh.WakeAccountEvents(caller, events, result.At(len(ops)-1))
	}
	if deviceLimit {
		oh.AckDeviceLimit(0)
		return
	}
	oh.AckReason("CONFLICT", "recovery_stale", false, details)
}
