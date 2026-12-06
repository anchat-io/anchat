// device-sessions-owed — handler for `device.sessions-owed`.
//
// The sessions of this account's removed devices that the gateway still
// honours: each a removed device's binding (device_session_bindings keeps it,
// RevokePurgeOps) whose `session_ended_at` is not set. A device of the account
// ends each at the gateway — Orama's device revoke, which only a device of the
// account can sign — and records it (device-session-ended). Until then the
// session is refused by every function that asks for the device, but could
// still reach one that does not, over the gateway's own routes.
//
// Each session comes WITH WHAT PROVES IT IS THAT DEVICE'S: the device's own signature over the pairing, kept from its bind
// (`binding_sig`, migration 0157), and its three public keys, kept from its
// credential by the revocation (`device_keys`, migration 0158). The device
// that ends the session also signs, with the account key, a statement naming
// it — a phone with no database erases itself on one — so it believes nothing
// of the pairing on this function's word: it hashes the keys against what its
// own verified roster chain listed for the device and verifies the signature
// under them first. `device_keys` is null when none were kept, which no
// revocation since 0158 leaves; the device names that as a pairing it cannot
// prove, never as nothing owed.
//
// And the SESSION's own proof (migration 0163): the `did`'s
// hardware key over the same bytes (`session_key_sig`) and its public key as
// the canonical JWK whose thumbprint is the `did` (`session_key_jwk`). The
// device's Ed25519 key can sign a binding for any `did`; only the session's
// key proves the session is the device's. The ending device checks it too.
//
// Asked by a device that stands, for its own account only.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	DeviceID string `json:"device_id"`
}

// sessionsOwedPage bounds one answer: a device ends them one by one, and asks
// again for the rest.
const sessionsOwedPage = 50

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
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	if !oh.RequireActiveDevice(caller, req.DeviceID) {
		return
	}
	var rows []struct {
		DeviceID        string  `json:"device_id"`
		SessionDeviceID string  `json:"session_device_id"`
		BindingSig      string  `json:"binding_sig"`
		SessionKeySig   string  `json:"session_key_sig"`
		SessionKeyJwk   string  `json:"session_key_jwk"`
		Suite           *int64  `json:"suite"`
		Ed25519Pub      *string `json:"ed25519_pub"`
		X25519Pub       *string `json:"x25519_pub"`
		MlkemPub        *string `json:"mlkem_pub"`
	}
	if !oh.DBQueryInto(
		`SELECT b.device_id, b.session_device_id, b.binding_sig, b.session_key_sig, b.session_key_jwk,
		        k.suite, k.ed25519_pub, k.x25519_pub, k.mlkem_pub
		   FROM device_session_bindings b
		   JOIN revoked_devices r ON r.user_id = b.user_id AND r.device_id = b.device_id
		   LEFT JOIN revoked_device_keys k ON k.user_id = b.user_id AND k.device_id = b.device_id
		  WHERE b.user_id = ? AND b.session_ended_at IS NULL
		  ORDER BY b.device_id LIMIT ?`,
		[]interface{}{caller, sessionsOwedPage}, &rows,
	) {
		oh.AckError("STORAGE_ERROR", "could not read the sessions owed an end", true)
		return
	}
	sessions := make([]map[string]interface{}, 0, len(rows))
	for _, r := range rows {
		var keys interface{}
		if r.Suite != nil && r.Ed25519Pub != nil && r.X25519Pub != nil && r.MlkemPub != nil {
			keys = map[string]interface{}{
				// The suite the keys were listed under: the keys hash the removed
				// device's roster entry commits to takes it.
				"suite": *r.Suite, "ed25519_pub": *r.Ed25519Pub, "x25519_pub": *r.X25519Pub, "mlkem_pub": *r.MlkemPub,
			}
		}
		sessions = append(sessions, map[string]interface{}{
			"device_id": r.DeviceID, "session_device_id": r.SessionDeviceID,
			"binding_sig": r.BindingSig, "session_key_sig": r.SessionKeySig,
			"session_key_jwk": r.SessionKeyJwk, "device_keys": keys,
		})
	}
	oh.AckOk(map[string]interface{}{"sessions": sessions})
}
