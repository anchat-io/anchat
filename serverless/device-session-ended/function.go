// device-session-ended — handler for `device.session-ended`.
//
// Ends at the gateway the session of a device this account removed, and
// records that it was: it is owed no more (device-sessions-owed). Only a
// removed device's binding is ended, and only for the session it names — a
// device that stands is never "ended" here, nor a session bound since — and
// ending it again changes nothing. The ending device signs the request with its
// own key (oh.DeviceSessionEndedMessage): an access token lifted off a phone
// could otherwise end every removed session — or record one ended that was not.
//
// THE REVOKE IS HERE. Under the namespace's device policy
// `function` a session may revoke only its own device; another device is
// revoked by the namespace's functions, through `revoke_device`
// (oh.RevokeDevice). The client used to revoke with the SDK and then call this
// to record it, and the gateway refused every such revoke
// (DEVICE_REVOKE_RESERVED). Why this function and not device-revoke or
// recovery-complete, which take the device off the roster: the removed phone
// erases itself only on evidence it can check with no database — the
// account's removal statement signed with I_acct, which only a device derives
// from the seed (`evidence`, src/infrastructure/auth/revocationEvidence.ts) —
// and only the owed-sessions path holds the session proved to be the removed
// device's (device-sessions-owed → the proof of pairing,
// sessionBindingProof.ts). The removal functions hold neither. The evidence is
// not checked here: the gateway keeps it verbatim and the removed phone
// verifies it under its own account key; the signature below covers the
// session, not the evidence, and needs none.
//
// The session is recorded ended only once the gateway has revoked it. A
// refusal records nothing and is retryable: the next ask revokes again, which
// changes nothing at the gateway if the first had landed.
//
// The keys the revocation kept to prove the session (`revoked_device_keys`,
// migration 0158) go in the same commit once no session of the device is owed
// an end: they were kept for that and nothing else.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	// The device that ended it: one of the account's that stands.
	DeviceID string `json:"device_id"`
	// The removed device whose session it ended.
	RevokedDeviceID string `json:"revoked_device_id"`
	// That session: the gateway device it revoked.
	SessionDeviceID string `json:"session_device_id"`
	// The ending device's Ed25519 signature over oh.DeviceSessionEndedMessage.
	Signature string `json:"signature"`
	// The account's signed removal statement naming that session and the
	// removed device (encodeRemovalEvidence): kept by the gateway with the
	// device's tombstone, at most oh.MaxRevocationEvidenceBytes.
	Evidence string `json:"evidence"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.DeviceID == "" || req.RevokedDeviceID == "" || req.SessionDeviceID == "" || req.Signature == "" ||
		req.Evidence == "" {
		oh.AckError("VALIDATION_FAILED",
			"device_id, revoked_device_id, session_device_id, signature and evidence are required", false)
		return
	}
	if len(req.Evidence) > oh.MaxRevocationEvidenceBytes {
		oh.AckError("VALIDATION_FAILED", "evidence is over the 16 KiB the gateway keeps", false)
		return
	}
	signature, okSig := oh.DecodeB64(req.Signature, 64)
	if !okSig {
		oh.AckError("VALIDATION_FAILED", "signature must be 64 bytes, base64", false)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	if !oh.RequireActiveDevice(caller, req.DeviceID) {
		return
	}
	// The key comes from the stored credential of the device that ended it.
	var keys []struct {
		Ed25519Pub string `json:"ed25519_pub"`
	}
	if !oh.DBQueryInto(
		`SELECT ed25519_pub FROM device_credentials WHERE user_id = ? AND device_id = ? LIMIT 1`,
		[]interface{}{caller, req.DeviceID}, &keys,
	) {
		oh.AckError("STORAGE_ERROR", "could not read the device's key", true)
		return
	}
	if len(keys) == 0 {
		oh.AckError("DEVICE_REVOKED", "this device was removed from your account", false)
		return
	}
	key, okKey := oh.DecodeB64(keys[0].Ed25519Pub, 32)
	if !okKey {
		oh.LogError("device-session-ended: the stored key of " + req.DeviceID + " is not 32 bytes of base64")
		oh.AckError("SERVER_ERROR", "the device's stored key cannot be read", false)
		return
	}
	if !oh.VerifyEd25519Strict(signature,
		oh.DeviceSessionEndedMessage(caller, req.DeviceID, req.RevokedDeviceID, req.SessionDeviceID), key) {
		oh.AckError("DEVICE_SIGNATURE_INVALID", "the signature is not this device's over this session's end", false)
		return
	}
	// The session must be a REMOVED device's binding of this account, before the
	// gateway is asked to end it: the gateway would revoke any device of the
	// account, a standing one included. Whether it was recorded ended before is
	// not asked: the revoke is repeated harmlessly, and the commit below marks
	// only one not marked.
	var bound []struct {
		DeviceID string `json:"device_id"`
	}
	if !oh.DBQueryInto(
		`SELECT b.device_id FROM device_session_bindings b
		  WHERE b.user_id = ? AND b.device_id = ? AND b.session_device_id = ?
		    AND EXISTS (SELECT 1 FROM revoked_devices r WHERE r.user_id = b.user_id AND r.device_id = b.device_id)
		  LIMIT 1`,
		[]interface{}{caller, req.RevokedDeviceID, req.SessionDeviceID}, &bound,
	) {
		oh.AckError("STORAGE_ERROR", "could not read the removed device's session", true)
		return
	}
	if len(bound) == 0 {
		// No removed device's session by that name: nothing to end, as the
		// commit below would have marked nothing.
		oh.AckOk(map[string]interface{}{"revoked_device_id": req.RevokedDeviceID, "ended": false})
		return
	}
	// The account's subject at the gateway, as the gateway gave it for this
	// call (the one device-join-request records): the removed device is a
	// device of the same account, so of the same subject.
	subject := oh.GetCallerJwtSubject()
	if subject == "" {
		oh.AckError("AUTH_REQUIRED", "missing or invalid auth", false)
		return
	}
	if !oh.RevokeDevice(subject, req.SessionDeviceID, req.Evidence) {
		// The reason is in the gateway's log alone. Nothing is recorded: the
		// session stays owed, and the next ask revokes again.
		oh.LogError("device-session-ended: the gateway did not revoke " + req.SessionDeviceID +
			" of removed device " + req.RevokedDeviceID)
		oh.AckError("DEVICE_REVOKE_FAILED", "the gateway did not end the removed device's session", true)
		return
	}
	result, err := oh.DBTransaction([]oh.DBOp{
		oh.Exec(
			`UPDATE device_session_bindings SET session_ended_at = `+oh.NowSQL+`
			  WHERE user_id = ? AND device_id = ? AND session_device_id = ? AND session_ended_at IS NULL
			    AND EXISTS (SELECT 1 FROM revoked_devices WHERE user_id = ? AND device_id = ?)`,
			caller, req.RevokedDeviceID, req.SessionDeviceID, caller, req.RevokedDeviceID,
		),
		oh.Exec(
			`DELETE FROM revoked_device_keys
			  WHERE user_id = ? AND device_id = ?
			    AND NOT EXISTS (SELECT 1 FROM device_session_bindings
			                     WHERE user_id = ? AND device_id = ? AND session_ended_at IS NULL)`,
			caller, req.RevokedDeviceID, caller, req.RevokedDeviceID,
		),
	})
	if err != nil {
		oh.AckDBError("device-session-ended: write failed", err)
		return
	}
	if len(result.Results) != 2 || result.Results[0].Error != "" {
		oh.AckError("STORAGE_ERROR", "could not read what the write marked", true)
		return
	}
	oh.AckOk(map[string]interface{}{
		"revoked_device_id": req.RevokedDeviceID, "ended": result.Results[0].RowsAffected > 0,
	})
}
