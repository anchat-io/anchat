// device-approve — handler for `device.approve`.
//
// APPROVAL IS A ROSTER. The approving device builds N+1 = N ∪ {D}, co-signs it
// with its own I_dev, has I_acct sign it, and sends it here. The server stores
// it under the chain rule, registers D's credential from the request D made,
// and marks the request approved — one commit, because a roster that lists D
// without its credential, or a credential with no roster listing it, is a
// device that is half there.
//
// WHAT THE SERVER CHECKS, AS DEFENSE IN DEPTH:
//   - the request is pending, inside its window, and its code transcript is
//     complete — the approver's nonce_A and the device's revealed nonce_D.
//     An approval before the reveal is an approval without the code the owner
//     was meant to compare;
//   - no OTHER request is open: the approver never approves while more than
//     one request exists, and neither does the server;
//   - the link is device-authorized and extends the head;
//   - the new device set is the head's plus EXACTLY the requested device, with
//     the credential hash of the credential the request carried — nothing
//     else added, nothing removed, nothing revoked. An approval is not a way
//     to slip a second device, or a revocation, past the owner's code check.
//
// D becomes a device only when its own chain verification finds it in a
// verified roster; this commit is what lets it find one.
//
// THE GATEWAY ADMITS THE SESSION AFTER THE ROSTER, NEVER BEFORE.
// Under the namespace's device policy `function` D is in a restricted session
// until a function of ours says so. Once the roster listing D
// has COMMITTED, the one admission AnChat's own proof (the code both phones
// showed, the approver's co-signature, the account's signature) stands behind
// is made here: `approve_device` for the session D's request recorded
// (device_join_requests.session_*) — not the caller's, which is the approver's
// own. The other order would leave a device admitted at the gateway that no
// roster lists whenever the commit then loses its race. A failure after the
// commit is told apart from a refused approval: the roster stands, the answer
// is a retryable CONFLICT `gateway_admission_refused`, and the retry finds its
// own link stored (StepUnchanged) and asks the gateway again. The device's own
// polls (device.join-status) ask it too.
//
// THE SAME COMMIT WRITES D'S SESSION BINDING (migration 0163), from the
// proof D's request carried: D's I_dev and its session's
// own hardware key over (user, D, did). A removed device's gateway session is
// ended by a device of the account from its binding (device-sessions-owed);
// a device approved and then removed before its own first bind used to have
// none, and so stayed an ACTIVE device at the gateway that nothing would end.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	DeviceID      string `json:"device_id"`
	RosterVersion int64  `json:"roster_version"`
	RosterBlob    string `json:"roster_blob"`
	AccountSig    string `json:"account_sig"`
	Cosig         string `json:"cosig"`
}

// The request, still open with its code transcript complete — the condition
// the roster row itself is written under, so an approval cannot land on a
// request that was denied between the read and the write.
// Its window is judged by the database too, at the moment of the write: a
// request that expires between the read and the write is not approved.
const requestOpen = `EXISTS (SELECT 1 FROM device_join_requests
                   WHERE user_id = ? AND device_id = ? AND status = 'pending'
                     AND expires_at_ms > ?
                     AND nonce_a IS NOT NULL AND nonce_d IS NOT NULL)`

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.DeviceID == "" || req.RosterVersion <= 0 || req.RosterBlob == "" ||
		req.AccountSig == "" || req.Cosig == "" {
		oh.AckError("VALIDATION_FAILED",
			"device_id and a signed roster (roster_version, roster_blob, account_sig, cosig) are required", false)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}

	link, ok := oh.ParseLinkRequest(caller, req.RosterVersion, req.RosterBlob, req.AccountSig, req.Cosig)
	if !ok {
		return
	}
	if link.Authorization.Kind != oh.AuthDevice {
		oh.AckReason("VALIDATION_FAILED", "approval_must_be_device_authorized", false, nil)
		return
	}

	chain, err := oh.LoadStoredChain(caller)
	if err != nil {
		oh.AckChainLoadError("device.approve: chain lookup failed", err)
		return
	}
	// Every revocation the stored chain made is recorded and purged first,
	// whatever this approval turns out to be (oh.HealRevocations).
	if err := oh.HealRevocations(caller, &chain); err != nil {
		oh.AckDBError("device.approve: revocation purge failed", err)
		return
	}
	if chain.Head == nil {
		oh.AckReason("NOT_FOUND", "no_roster", false, nil)
		return
	}
	if chain.AccountPublicKey == nil {
		oh.AckChainLoadError("device.approve", &oh.CorruptChainError{Msg: "a roster is stored with no pinned account key"})
		return
	}
	announce, ok := oh.RosterAnnouncementFor(caller)
	if !ok {
		oh.AckError("STORAGE_ERROR", "contact lookup failed", true)
		return
	}

	now := oh.NowMillis()
	var own []oh.JoinRequest
	var others []struct {
		DeviceID string `json:"device_id"`
	}
	if err := oh.DBQueryBatchInto([]oh.DBOp{
		oh.JoinRequestQuery(caller, req.DeviceID),
		oh.Query(
			`SELECT device_id FROM device_join_requests
			  WHERE user_id = ? AND device_id != ? AND status = 'pending' AND expires_at_ms > ?`,
			caller, req.DeviceID, now,
		),
	}, []interface{}{&own, &others}); err != nil {
		oh.AckDBError("device.approve: request lookup failed", err)
		return
	}
	var r *oh.JoinRequest
	if len(own) > 0 {
		r = &own[0]
	}

	step := oh.ExtendChain(chain.Head, link, chain.AccountPublicKey)
	switch step.Kind {
	case oh.StepUnchanged:
		// OUR OWN EARLIER ATTEMPT: this approval is the head. It committed
		// whole — roster, credential and status together — so the request
		// says approved; anything else is a state no write produces. What
		// came after that commit (the contacts' announcement) may not have
		// happened, and is repeated.
		if r == nil || r.Status != "approved" {
			oh.AckChainLoadError("device.approve", &oh.CorruptChainError{Msg: "the approval roster is stored but its request is not approved"})
			return
		}
		session := r.GatewaySession()
		if !session.Admit() {
			oh.AckGatewayAdmissionRefused()
			return
		}
		report, err := oh.FinishRoster(caller, &chain, link, announce)
		if err != nil {
			oh.AckDBError("device.approve: revocation purge failed", err)
			return
		}
		oh.AckOk(report.AckFields(map[string]interface{}{
			"device_id": req.DeviceID, "roster_version": link.RosterVersion, "status": "approved", "deduped": true,
			"gateway_approved": session.Pending,
		}))
		return
	case oh.StepExtended:
	default:
		oh.AckChainStep(step)
		return
	}

	// Signed now, by a device valid now.
	if !oh.LinkAuthorityHolds("device.approve", caller, chain.Head, link) {
		return
	}
	if !oh.AckUnlessOpen(r, now) {
		return
	}
	if r.NonceA == nil || r.NonceD == nil {
		oh.AckReason("CONFLICT", "code_incomplete", false, nil)
		return
	}
	if len(others) > 0 {
		oh.AckReason("CONFLICT", "join_pending", false, nil)
		return
	}
	cred, err := r.DecodedCredential()
	if err != nil {
		oh.AckChainLoadError("device.approve", err)
		return
	}
	if cred.UserID != caller || cred.DeviceID != req.DeviceID {
		oh.AckChainLoadError("device.approve", &oh.CorruptChainError{Msg: "the stored request credential is not this device's"})
		return
	}
	// The session D asked through, proved D's by both keys when it asked
	// (device-join-request). A request on file without it predates migration
	// 0163, which expired every one.
	if r.BindingSig == "" || r.SessionKeySig == "" || r.SessionKeyJwk == "" || r.SessionDeviceID == "" {
		oh.AckChainLoadError("device.approve", &oh.CorruptChainError{Msg: "an open request carries no session binding proof"})
		return
	}
	// The delivery keys D's request held, judged against the credential about
	// to be registered as a genesis judges its own: D is never registered
	// without the keys its credential commits to, or every bundle of it would
	// be refused and no session to it could be made.
	deliveryKeys, reason := r.HeldDeliveryKeys(cred.DeviceCredential)
	if reason != "" {
		oh.AckReason("VALIDATION_FAILED", reason, false, nil)
		return
	}
	// Exactly the requested device, under exactly its credential's entry —
	// and nothing else, but for the lapsed companions every link prunes.
	if !oh.DevicesPlusPruned(chain.Head.Roster, link, req.DeviceID, cred.DeviceCredential) {
		oh.AckReason("VALIDATION_FAILED", "approval_must_add_exactly_the_requested_device", false, nil)
		return
	}

	// One commit: the roster (only while the request is still open), the
	// credential and the status (only if this roster is the one that landed),
	// and the account-topic events `roster.changed` and `join_answered` (only
	// then too).
	answeredAt := oh.NowIso()
	ours, oursArgs := oh.RosterRowIsOurs(caller, link)
	// A companion the approval prunes commits to the profile this device verified; its version is held to the stored head.
	removal, ok := oh.RemovalProfileGuard(chain.Head, link)
	if !ok {
		return
	}
	landed, _, err := oh.CommitRoster(oh.RosterCommit{
		UserID: caller, Link: link, Blob: req.RosterBlob,
		Guard: requestOpen, GuardArgs: []interface{}{caller, req.DeviceID, now}, Removal: removal,
		With: append([]oh.DBOp{
			// The credential with the delivery keys it commits to; the request
			// row lets go of its copy in the same commit.
			oh.CredentialRowOp(caller, cred, deliveryKeys, r.DisplayName, link),
			oh.Exec(
				`UPDATE device_join_requests SET status = 'approved', answered_at = ?, `+oh.ClearHeldDeliveryKeys+`
				  WHERE user_id = ? AND device_id = ? AND status = 'pending' AND `+ours,
				append([]interface{}{answeredAt, caller, req.DeviceID}, oursArgs...)...,
			),
		}, oh.AdmissionBindingOps(caller, req.DeviceID, r.SessionDeviceID, r.BindingProof(), ours, oursArgs)...),
		Events: []oh.AccountEvent{{
			Type: "device.join_answered",
			Data: map[string]interface{}{"device_id": req.DeviceID, "status": "approved"},
			IDs:  map[string]string{"device_id": req.DeviceID, "status": "approved"},
		}},
	})
	if err != nil {
		oh.AckDBError("device.approve: write failed", err)
		return
	}
	if !landed && oh.AckIfRemovalProfileStale(caller, removal) {
		return
	}
	if !landed {
		// Nothing landed. Two different reasons, told apart: the request was
		// answered or ran out meanwhile, or another link took the version.
		after, err := oh.LoadJoinRequest(caller, req.DeviceID)
		if err != nil {
			oh.AckDBError("device.approve: request re-read failed", err)
			return
		}
		if !oh.AckUnlessOpen(after, oh.NowMillis()) {
			return
		}
		oh.AckReason("CONFLICT", "roster_version_taken", false, nil)
		return
	}

	// The gateway's admission of the session D asked through, now that the
	// roster listing D is stored (see the top of this file).
	session := r.GatewaySession()
	if !session.Admit() {
		oh.AckGatewayAdmissionRefused()
		return
	}

	// The contacts, after the commit and in commits of their own. The
	// approval itself is what matters; an announcement that failed to persist
	// is a slower discovery, counted in the ack, not a failed approval the
	// approver would retry.
	report, err := oh.FinishRoster(caller, &chain, link, announce)
	if err != nil {
		oh.AckDBError("device.approve: revocation purge failed", err)
		return
	}
	oh.AckOk(report.AckFields(map[string]interface{}{
		"device_id":        req.DeviceID,
		"roster_version":   link.RosterVersion,
		"status":           "approved",
		"gateway_approved": session.Pending,
	}))
}
