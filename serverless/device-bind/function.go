// device-bind — handler for `device.bind`.
//
// Binds the caller's session to one of the account's own devices: the session
// is the gateway's (`did`, a hardware key the client cannot state), the device
// is AnChat's (its key-set id, which the client can). The device proves it is
// the one binding — its Ed25519 key, the one its credential and roster list,
// signs `oh.DeviceSessionMessage(user, device, did)` — and from then on a call
// naming the device is taken only from that session (oramahost/devicesession.go).
//
// That is what stops a device the account removed: its session still works at
// the gateway until it expires, but it holds no other device's key, so it can
// bind none, and naming one it is not bound to is refused everywhere
// (DEVICE_SESSION_MISMATCH).
//
// Only a device the roster lists binds (registered, or lapsed — a primary's
// revive is sent through its session too). Binding a device again to a new
// session (its hardware key replaced) replaces its binding; a session bound
// to another device of the account is moved to this one, in the same commit:
// one device per session. The same binding again answers ok.
//
// The signature is KEPT with the binding (migration 0157). Once the device is
// removed, the device of the account that ends its session at the gateway
// signs, with the account key, a statement naming this session — one a phone
// with no database erases itself on — and it does so only on this proof,
// checked under keys its own verified roster chain listed for the device
// (device-sessions-owed, RevokedSessionEnder). Without
// it the pairing was the server's word alone.
//
// THE SESSION'S OWN KEY SIGNS TOO (migration 0163). The
// device's Ed25519 key signs whatever bytes it is handed — a binding over any
// `did` included — so on its own it let a removed device, or whoever held its
// key, name a healthy phone's session as its own. The `did`'s hardware key now
// signs the same bytes (`session_key_sig`, ES256), its public key sent as the
// canonical JWK whose thumbprint IS the `did` (`session_key_jwk`): only the
// install that holds the session can make it (oramahost/sessionbinding.go).
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	DeviceID string `json:"device_id"`
	// The session the device signed over: the access token's `did`.
	SessionDeviceID string `json:"session_device_id"`
	// The device's Ed25519 signature over oh.DeviceSessionMessage, standard base64.
	Signature string `json:"signature"`
	// The session's hardware key over the same bytes: base64url r ‖ s.
	SessionKeySig string `json:"session_key_sig"`
	// That key's public key, as the canonical JWK its thumbprint (`did`) is of.
	SessionKeyJwk string `json:"session_key_jwk"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.DeviceID == "" || req.SessionDeviceID == "" || req.Signature == "" ||
		req.SessionKeySig == "" || req.SessionKeyJwk == "" {
		oh.AckError("VALIDATION_FAILED",
			"device_id, session_device_id, signature, session_key_sig and session_key_jwk are required", false)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	session := oh.CallerDeviceID()
	if session == "" {
		oh.AckError("DEVICE_SESSION_REQUIRED", oh.DeviceSessionRequiredMessage, false)
		return
	}
	// Signed over another session than the one this call came through: the
	// device's token moved on (a new hardware key) before the socket took it.
	// Not a bad signature — asked again once the socket carries the token the
	// device signed over.
	if req.SessionDeviceID != session {
		oh.AckError("DEVICE_SESSION_CHANGED", "this call came through another session than the one signed", true)
		return
	}

	standing, ok := oh.DeviceStanding(caller, req.DeviceID)
	if !ok {
		oh.AckError("STORAGE_ERROR", "device standing lookup failed", true)
		return
	}
	if standing != "registered" && standing != "expired" {
		// Removed, waiting, denied or not registered yet: said by the one
		// answer every function gives for it.
		oh.AckUnlessDeviceStands(standing, true)
		return
	}

	// The key comes from the stored credential, not from the request.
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
		// Listed a moment ago and gone now: removed in between.
		oh.AckError("DEVICE_REVOKED", "this device was removed from your account", false)
		return
	}
	key, okKey := oh.DecodeB64(keys[0].Ed25519Pub, 32)
	if !okKey {
		oh.LogError("device-bind: the stored key of " + req.DeviceID + " is not 32 bytes of base64")
		oh.AckError("SERVER_ERROR", "the device's stored key cannot be read", false)
		return
	}
	proof, reason := oh.VerifySessionBindingProof(caller, req.DeviceID, session, key,
		req.Signature, req.SessionKeySig, req.SessionKeyJwk)
	switch reason {
	case "":
	case oh.ReasonSessionKeySigInvalid:
		// Not the session's own key over this device: the caller does not
		// hold the session it names, or names a device it is not.
		oh.AckReason("DEVICE_SIGNATURE_INVALID", reason, false, nil)
		return
	default:
		oh.AckError("DEVICE_SIGNATURE_INVALID", "the signature is not this device's over this session", false)
		return
	}

	// The device still listed WHEN WRITTEN, not only when its standing was
	// read: a removal committing in between must not leave this session bound
	// to a removed device, nor its old session unbound and never ended.
	const stillListed = `EXISTS (SELECT 1 FROM device_credentials WHERE user_id = ? AND device_id = ?)
	   AND NOT EXISTS (SELECT 1 FROM revoked_devices WHERE user_id = ? AND device_id = ?)`
	listedArgs := []interface{}{caller, req.DeviceID, caller, req.DeviceID}
	result, err := oh.DBTransaction([]oh.DBOp{
		// The keys kept for the device it moves from, if that one was removed
		// (RevokePurgeOps): its session is this device's now, so no device
		// owes it an end, and nothing of the removed device stays behind.
		oh.Exec(
			`DELETE FROM revoked_device_keys
			  WHERE user_id = ? AND device_id IN (
			        SELECT device_id FROM device_session_bindings
			         WHERE user_id = ? AND session_device_id = ? AND device_id <> ?)
			    AND `+stillListed,
			append([]interface{}{caller, caller, session, req.DeviceID}, listedArgs...)...,
		),
		// One device per session: a session the account bound to another of
		// its devices is this one's now.
		oh.Exec(
			`DELETE FROM device_session_bindings
			  WHERE user_id = ? AND session_device_id = ? AND device_id <> ? AND `+stillListed,
			append([]interface{}{caller, session, req.DeviceID}, listedArgs...)...,
		),
		// With both keys' proof of it. A new session replaces the row; the
		// same session with the same proof changes nothing; the same session
		// with another proof — ES256 signs a message a new way each time, and a
		// row admitted in the minutes between migration 0163 and this
		// function's deploy has none — takes the one just verified.
		oh.Exec(
			`INSERT INTO device_session_bindings
			   (user_id, device_id, session_device_id, binding_sig, session_key_sig, session_key_jwk, bound_at)
			 SELECT ?, ?, ?, ?, ?, ?, `+oh.NowSQL+` WHERE `+stillListed+`
			 ON CONFLICT(user_id, device_id) DO UPDATE
			   SET session_device_id = excluded.session_device_id, binding_sig = excluded.binding_sig,
			       session_key_sig = excluded.session_key_sig, session_key_jwk = excluded.session_key_jwk,
			       bound_at = excluded.bound_at
			 WHERE device_session_bindings.session_device_id <> excluded.session_device_id
			    OR device_session_bindings.binding_sig <> excluded.binding_sig
			    OR device_session_bindings.session_key_sig <> excluded.session_key_sig
			    OR device_session_bindings.session_key_jwk <> excluded.session_key_jwk`,
			append([]interface{}{caller, req.DeviceID, session, proof.BindingSig, proof.SessionKeySig, proof.SessionKeyJwk},
				listedArgs...)...,
		),
		// What this commit left: the session is this device's, or the device
		// was removed meanwhile.
		oh.Query(
			`SELECT session_device_id FROM device_session_bindings
			  WHERE user_id = ? AND device_id = ? LIMIT 1`,
			caller, req.DeviceID,
		),
	})
	if err != nil {
		oh.AckDBError("device-bind: commit failed", err)
		return
	}
	if len(result.Results) != 4 || result.Results[3].Error != "" {
		oh.AckError("STORAGE_ERROR", "could not read back the binding", true)
		return
	}
	readBack := result.Results[3]
	if len(readBack.Rows) == 0 {
		// The guard held nothing: the device was removed meanwhile.
		oh.AckError("DEVICE_REVOKED", "this device was removed from your account", false)
		return
	}
	if readBack.Rows[0]["session_device_id"] != session {
		// Bound through its other session by a bind that landed after this
		// one (its hardware key replaced): this session is not the device's.
		oh.AckError("DEVICE_SESSION_MISMATCH", oh.DeviceSessionMismatchMessage, true)
		return
	}
	oh.AckOk(map[string]interface{}{"device_id": req.DeviceID, "session_device_id": session})
}
