// keyring-fetch — handler for `keyring.fetch`. Serves the account's OWN-DEVICE
// KEYRING ciphertext to the account's own devices. The server cannot read it (keyring-publish says how it is sealed).
//
// WHO: the account itself, finished, from a device that stands. There is no
// relation path — KeyAccess is self only here — so any other id is refused, and a
// pending session is refused by the router (the op is not open to pending devices:
// a device that has not been approved must not read the key material of the
// account it is waiting to join).
//
//	Request:  { user_id, have_version? }
//	Response: { status: "none" }
//	        | { status: "up_to_date", epoch, version, suite }
//	        | { status: "ok", epoch, version, suite, ciphertext }
//
// "none" (no keyring written yet) and "up_to_date" (the caller already holds this
// version) are two facts, and neither is an error.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	UserID string `json:"user_id"`
	// A pointer: 0 is a version the caller could hold only if it held nothing,
	// and absent is not the same as that.
	HaveVersion *int64 `json:"have_version"`
}

type keyringRow struct {
	Epoch      int64  `json:"epoch"`
	Version    int64  `json:"version"`
	Suite      int    `json:"suite"`
	Ciphertext string `json:"ciphertext"`
}

const readSQL = `SELECT epoch, version, suite, ciphertext FROM profile_keyrings WHERE user_id = ? LIMIT 1`

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.UserID == "" {
		oh.AckError("VALIDATION_FAILED", "user_id required", false)
		return
	}
	if req.HaveVersion != nil && *req.HaveVersion < 0 {
		oh.AckReason("VALIDATION_FAILED", "have_version_negative", false, nil)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	if caller != req.UserID {
		oh.AckError("AUTH_FORBIDDEN", "user_id must match caller", false)
		return
	}
	device, ok := oh.SessionDeviceOf(caller, "")
	if !ok {
		oh.AckError("STORAGE_ERROR", "device standing lookup failed", true)
		return
	}
	if device == "" {
		oh.AckError("DEVICE_SESSION_REQUIRED", oh.DeviceSessionRequiredMessage, false)
		return
	}
	if !oh.RequireActiveDevice(caller, device) {
		return
	}

	var rows []keyringRow
	if !oh.DBQueryInto(readSQL, []interface{}{req.UserID}, &rows) {
		oh.AckError("STORAGE_ERROR", "could not read the keyring", true)
		return
	}
	if len(rows) == 0 {
		oh.AckOk(map[string]interface{}{"status": "none"})
		return
	}
	r := rows[0]
	if req.HaveVersion != nil && *req.HaveVersion == r.Version {
		oh.AckOk(map[string]interface{}{
			"status": "up_to_date", "epoch": r.Epoch, "version": r.Version, "suite": r.Suite})
		return
	}
	oh.AckOk(map[string]interface{}{
		"status": "ok", "epoch": r.Epoch, "version": r.Version, "suite": r.Suite,
		"ciphertext": r.Ciphertext})
}
