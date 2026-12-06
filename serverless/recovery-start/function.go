// recovery-start — handler for `recovery.start`.
//
// The owner has lost every device. Holding the seed, they unlocked the vault
// with the recovery words (recovery.unlock), and now D — the phone in their
// hand — builds roster N+1: D added, the lost devices revoked by default,
// co-signed by R and signed by I_acct.
//
// IT IS NOT STORED. It is HELD, here, for 24 hours of server time, while
// every device of the account is alerted and any active one can cancel it
// (recovery.cancel). Only after that does recovery.complete store it. The
// delay is always 24 hours: the server cannot tell a device that is offline
// from one that is lost, and a lost phone is exactly the case where waiting
// costs nothing. If no device of the owner's is online for those 24 hours,
// a thief with the seed AND the words wins (accepted by the owner).
//
// THE ONE EXCEPTION: A HEAD THAT LISTS NO DEVICE. The 24
// hours exist so the account's devices can cancel a recovery their owner did
// not start; with none listed nobody can cancel, and the wait only delays the
// owner whose only phone was Forgotten. The recovery is then due the moment it
// starts (`execute_after_ms` = now, which recovery.complete already admits: it
// refuses only `now < execute_after_ms`). Nothing else in the commit changes —
// the words, the binding proof, the event with its real `execute_after_ms`.
// Nobody else can make that state to exploit it: an empty head is made only by
// the account's own removals (a device removing itself, or the last of them
// removing the rest); a recovery must ADD exactly its device (`AddsOnly`) so
// never leaves one empty; and a pending device cannot remove anyone. A device
// the head still lists counts, lapsed or not (it may renew and cancel).
//
// Checked now, so a recovery that could never complete is refused up front:
// the link extends the head under the chain rule with R's co-signature; it
// adds exactly D, whose credential I_acct signed; and no other recovery is
// open.
//
// THE RECOVERY NAMES ITS GATEWAY SESSION. Under the namespace's
// device policy `function` the recovering phone is in a restricted session at
// the gateway (an account whose devices were all revoked counts its next device
// as pending too), and recovery.complete is what finally admits it. The session
// to admit is recorded here from the gateway's own word — its `did`, its
// subject, whether it is held pending — because recovery.complete may be called
// by ANY session of the account's seed: approving "the caller" there would hand
// the gateway's admission to whoever called it after the 24 hours, not to the
// device whose recovery waited (oramahost/gatewaysession.go).
//
// AND IT PROVES THAT SESSION IS D'S (migration 0163): D's
// I_dev and the session's own hardware key over (user, D, did)
// (oramahost/sessionbinding.go). Held with the recovery, and written as D's
// binding by recovery.complete's own commit, so D's session is on file, proved,
// from the moment it is admitted — a device that is never bound afterwards is
// still ended at the gateway when it is removed.
//
// THE PHONE'S OWN JOIN REQUEST IS WITHDRAWN (migration 0165).
// A phone that signed in with the seed first asked to join
// (device.join-request) and only then, with the words, started this recovery.
// Two ways in were open for one device: when the owner cancelled the recovery
// the request was still pending, and they were at once asked to review the
// phone they had just turned away. So the commit that holds the recovery also
// closes THIS device's pending request as 'withdrawn' — its own fact: not
// 'expired' (the phone would be told to ask again), not 'denied' (final for
// the id, and this phone is still to be admitted by recovery.complete) — and
// announces it as `device.join_answered` so the owner's devices drop the review
// card. Only this device's request, only while this recovery is the one held;
// another device's request and another account's are not touched.
//
// D'S DELIVERY KEYS ARE HELD WITH THE RECOVERY. D's
// credential commits to its delivery key by hash; the keys travel beside it,
// are held to that hash here, and wait in the recovery row until
// recovery.complete writes them onto D's credential row in the commit that
// registers it. A withdrawn join request lets go of the keys it held.
//
// THE GATEWAY SESSION IS LEFT ALONE. The session this recovery names stays
// pending at the gateway: recovery.complete admits it, and a `deny_device`
// here would end the very session the recovery is to admit. Nothing is asked
// of the gateway in this function but who the caller's session is.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	RosterVersion int64  `json:"roster_version"`
	RosterBlob    string `json:"roster_blob"`
	AccountSig    string `json:"account_sig"`
	Cosig         string `json:"cosig"`
	// D's credential, base64 encodeCredential, with I_acct's signature.
	Credential string `json:"credential"`
	// The binding of the session this recovery is started through to D
	// (oh.VerifySessionBindingProof): I_dev's and the session key's.
	BindingSig    string `json:"binding_sig"`
	SessionKeySig string `json:"session_key_sig"`
	SessionKeyJwk string `json:"session_key_jwk"`
	// The delivery key D's credential commits to, standard base64: held
	// with the recovery until recovery.complete registers both.
	DeliveryX25519Pub string `json:"delivery_x25519_pub"`
	DeliveryMlkemPub  string `json:"delivery_mlkem_pub"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.RosterVersion <= 0 || req.RosterBlob == "" || req.AccountSig == "" || req.Cosig == "" {
		oh.AckError("VALIDATION_FAILED",
			"a signed roster (roster_version, roster_blob, account_sig, cosig) is required", false)
		return
	}
	credBytes, ok := oh.DecodeB64(req.Credential, -1)
	if !ok {
		oh.AckError("VALIDATION_FAILED", "credential must be base64", false)
		return
	}
	cred, err := oh.DecodeCredential(credBytes)
	if err != nil {
		oh.AckUnreadable(err)
		return
	}
	// The delivery key the credential commits to, held to it before
	// anything is stored, as a genesis holds its own: a recovery that would
	// register D without it is refused now, not a day from now.
	deliveryKeys, reason := oh.ReadDeliveryKeys(req.DeliveryX25519Pub, req.DeliveryMlkemPub, cred.DeviceCredential)
	if reason != "" {
		oh.AckReason("VALIDATION_FAILED", reason, false, nil)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	if cred.UserID != caller {
		oh.AckError("AUTH_FORBIDDEN", "the credential is not the caller's account", false)
		return
	}
	// The session this recovery is started through, from the gateway.
	session, ok := oh.CallerGatewaySession()
	if !ok {
		return
	}
	// ... and D's, by both keys.
	proof, reason := oh.VerifySessionBindingProof(caller, cred.DeviceID, session.DeviceID, cred.Ed25519Pub,
		req.BindingSig, req.SessionKeySig, req.SessionKeyJwk)
	if reason != "" {
		oh.AckReason("AUTH_FORBIDDEN", reason, false, nil)
		return
	}

	link, ok := oh.ParseLinkRequest(caller, req.RosterVersion, req.RosterBlob, req.AccountSig, req.Cosig)
	if !ok {
		return
	}
	if link.Authorization.Kind != oh.AuthRecovery {
		oh.AckReason("VALIDATION_FAILED", "recovery_must_be_recovery_authorized", false, nil)
		return
	}

	chain, err := oh.LoadStoredChain(caller)
	if err != nil {
		oh.AckChainLoadError("recovery.start: chain lookup failed", err)
		return
	}
	if chain.Head == nil {
		oh.AckReason("NOT_FOUND", "no_roster", false, nil)
		return
	}
	if chain.AccountPublicKey == nil {
		oh.AckChainLoadError("recovery.start", &oh.CorruptChainError{Msg: "a roster is stored with no pinned account key"})
		return
	}
	if !oh.VerifyCredentialSignature(cred, chain.AccountPublicKey) {
		oh.AckReason("AUTH_FORBIDDEN", "credential_signature_invalid", false, nil)
		return
	}
	if oh.AckIfDeviceIDHeldElsewhere("recovery.start", caller, cred.DeviceID) {
		return
	}

	pending, err := oh.LoadPendingRecovery(caller)
	if err != nil {
		oh.AckDBError("recovery.start: lookup failed", err)
		return
	}
	pendingHash := oh.B64Encode(oh.RosterLinkHash(link))
	if pending != nil && pending.PendingHash == pendingHash && pending.CancelledAtMs == nil &&
		pending.SessionDeviceID == session.DeviceID && pending.SessionSubject == session.Subject {
		// OUR OWN RETRY, from the session it was started through: this
		// recovery is already held (or already done). The same roster from
		// ANOTHER session is no retry — the admission on record is not
		// movable by whoever else held the bytes — and falls to "one open
		// recovery" below.
		oh.AckOk(map[string]interface{}{
			"device_id": pending.DeviceID, "execute_after_ms": pending.ExecuteAfterMs,
			"pending_hash": pendingHash, "deduped": true,
		})
		return
	}
	if pending != nil && pending.Open() {
		oh.AckReason("CONFLICT", "recovery_pending", false, nil)
		return
	}

	if step := oh.ExtendChain(chain.Head, link, chain.AccountPublicKey); step.Kind != oh.StepExtended {
		oh.AckChainStep(step)
		return
	}
	if !oh.AddsOnly(chain.Head.Roster, link, cred.DeviceID, cred.DeviceCredential) {
		oh.AckReason("VALIDATION_FAILED", "recovery_must_add_exactly_the_new_device", false, nil)
		return
	}
	// Not signed in the future. The link is stored a day from now
	// by recovery.complete, which does not ask again: its `issued_at` is old by
	// design then.
	if !oh.LinkAuthorityHolds("recovery.start", caller, chain.Head, link) {
		return
	}

	// A recovery's removals commit to no profile: the recovering device
	// is pending and reads nothing, so it verified nothing, and the chain rule above refused any
	// link that says otherwise ("removal-profile-commitment"). There is no profile version to hold
	// in this commit. The residual: during a recovery, a removed device that
	// colludes with a hostile gateway can steer which of its published profiles the restore reads
	// — name, bio and avatar, never messages.

	now := oh.NowMillis()
	executeAfter := now + oh.RecoveryDelayMs
	if len(chain.Head.Roster.Devices) == 0 {
		// NO DEVICE LEFT TO CANCEL: the head this
		// recovery extends lists nobody, so the wait is due at once. The
		// decision is the stored, verified head's, never the request's.
		executeAfter = now
	}
	// A closed recovery (cancelled, completed, or closed as stale by
	// recovery.complete) may be replaced; an open one never — the one-open
	// rule holds in the write itself, not only in the read above.
	//
	// Every device of the account is told, and the owner alerted:
	// this is the 24 hours in which they can say no. The event is in the same
	// commit as the recovery, and only if THIS recovery is the one now held.
	events := []oh.AccountEvent{{
		Type: "recovery.started",
		Data: map[string]interface{}{"device_id": cred.DeviceID, "execute_after_ms": executeAfter},
		IDs:  map[string]string{"device_id": cred.DeviceID},
	}}
	held := `EXISTS (SELECT 1 FROM pending_recoveries
	                  WHERE user_id = ? AND pending_hash = ? AND requested_at_ms = ?
	                    AND cancelled_at_ms IS NULL AND completed_at_ms IS NULL)`
	// This device's own request to join, closed in the same commit and only
	// while THIS recovery is the one held; its event only if the row says so.
	answeredAt := oh.NowIso()
	withdrawnEvents := []oh.AccountEvent{{
		Type: "device.join_answered",
		Data: map[string]interface{}{"device_id": cred.DeviceID, "status": "withdrawn"},
		IDs:  map[string]string{"device_id": cred.DeviceID, "status": "withdrawn"},
	}}
	withdrawnNow := `EXISTS (SELECT 1 FROM device_join_requests
	                  WHERE user_id = ? AND device_id = ? AND status = 'withdrawn' AND answered_at = ?)`
	withdrawn := []oh.DBOp{oh.Exec(
		`UPDATE device_join_requests SET status = 'withdrawn', answered_at = ?, `+oh.ClearHeldDeliveryKeys+`
		  WHERE user_id = ? AND device_id = ? AND status = 'pending' AND `+held,
		answeredAt, caller, cred.DeviceID, caller, pendingHash, now,
	)}
	ops := []oh.DBOp{oh.Exec(
		`INSERT INTO pending_recoveries
		   (user_id, roster_version, roster_blob, account_sig, cosig, credential, device_id, pending_hash,
		    requested_at_ms, execute_after_ms, cancelled_at_ms, cancelled_by, completed_at_ms,
		    session_subject, session_device_id, session_device_pending,
		    binding_sig, session_key_sig, session_key_jwk,
		    delivery_x25519_pub, delivery_mlkem_pub)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(user_id) DO UPDATE SET
		   roster_version = excluded.roster_version, roster_blob = excluded.roster_blob,
		   account_sig = excluded.account_sig, cosig = excluded.cosig, credential = excluded.credential,
		   device_id = excluded.device_id, pending_hash = excluded.pending_hash,
		   requested_at_ms = excluded.requested_at_ms, execute_after_ms = excluded.execute_after_ms,
		   cancelled_at_ms = NULL, cancelled_by = NULL, completed_at_ms = NULL,
		   session_subject = excluded.session_subject, session_device_id = excluded.session_device_id,
		   session_device_pending = excluded.session_device_pending,
		   binding_sig = excluded.binding_sig, session_key_sig = excluded.session_key_sig,
		   session_key_jwk = excluded.session_key_jwk,
		   delivery_x25519_pub = excluded.delivery_x25519_pub,
		   delivery_mlkem_pub = excluded.delivery_mlkem_pub
		 WHERE pending_recoveries.cancelled_at_ms IS NOT NULL OR pending_recoveries.completed_at_ms IS NOT NULL`,
		caller, link.RosterVersion, req.RosterBlob, req.AccountSig, req.Cosig, req.Credential,
		cred.DeviceID, pendingHash, now, executeAfter,
		session.Subject, session.DeviceID, session.PendingColumn(),
		proof.BindingSig, proof.SessionKeySig, proof.SessionKeyJwk,
		oh.B64Encode(deliveryKeys.X25519Pub), oh.B64Encode(deliveryKeys.MlkemPub),
	)}
	ops = append(ops, withdrawn...)
	ops = append(ops, oh.AccountEventsOps(caller, events, held, caller, pendingHash, now)...)
	ops = append(ops, oh.AccountEventsOps(caller, withdrawnEvents, withdrawnNow, caller, cred.DeviceID, answeredAt)...)
	result, err := oh.DBTransaction(ops)
	if err != nil {
		oh.AckDBError("recovery.start: write failed", err)
		return
	}
	if result.At(0).RowsAffected == 0 {
		// An open recovery is held.
		oh.AckReason("CONFLICT", "recovery_pending", false, nil)
		return
	}
	// The withdrawal's event exists only if this commit withdrew a request: the
	// wake carries exactly the events that landed, at the seqs they landed at.
	woken := append([]oh.AccountEvent{}, events...)
	if result.At(1).RowsAffected > 0 {
		woken = append(woken, withdrawnEvents...)
	}
	oh.WakeAccountEvents(caller, woken, result.At(len(ops)-1))
	oh.PushSecurityAlert(caller, cred.DeviceID)

	oh.AckOk(map[string]interface{}{
		"device_id":        cred.DeviceID,
		"execute_after_ms": executeAfter,
		"pending_hash":     pendingHash,
	})
}
