// keyring-publish — handler for `keyring.publish`. Stores the account's OWN-DEVICE
// KEYRING: one ciphertext holding every
// profile key other accounts have granted its devices, so a new device that got
// the root by mail reads the rest here and has every contact's profile without
// opening a chat. The server cannot read it: the devices seal it under
// HKDF(the current profile root, "anchat-profile-keyring-v1"), padded, the cipher
// suite bound inside the sealed bytes — and stored in the clear, so a reader that
// does not know it says so by name.
//
// WHO: the account itself, finished, from a device that stands. Only the owner's
// own devices read or write it; there is no relation path (KeyAccess is self only
// here) and a pending device is refused by the router.
//
// COMPARE-AND-SET, exactly like `profile.publish`: the write lands only if
// `expected_version` is the stored version (0 when none) and `epoch` is the
// profile's CURRENT epoch (the root that sealed it; a keyring needs a profile).
// A lost race is `CONFLICT` / `keyring_version`, a keyring sealed under another
// epoch's root is `CONFLICT` / `keyring_epoch`, each with the numbers the client
// needs to re-read and rebuild. Both checks are in the commit's guard.
//
// THE REQUEST KEY is the outbox row's nonce and the digest covers the account and
// the nonce only: a retry reseals from the latest state, so its bytes legitimately
// differ between sends of one write. A write that landed is answered as it was.
//
// The event on the owner's own topic carries ids and numbers, never content.
package main

import (
	oh "anchat/serverless/oramahost"
)

const maxEpoch = 0xffffffff

type request struct {
	UserID string `json:"user_id"`
	// The outbox row's key (OutboxFlusher sets `nonce` on every op).
	Nonce           string `json:"nonce"`
	ExpectedVersion *int64 `json:"expected_version"`
	Epoch           int64  `json:"epoch"`
	Suite           int    `json:"suite"`
	Ciphertext      string `json:"ciphertext"`
}

// requestKey is what a retry must repeat: the account and the nonce.
type requestKey struct {
	UserID string `json:"user_id"`
	Nonce  string `json:"nonce"`
}

// current is where the profile and its keyring stand: zeros when there is none.
type current struct {
	ProfileEpoch int64 `json:"profile_epoch"`
	Version      int64 `json:"version"`
}

const readCurrentSQL = `SELECT COALESCE((SELECT MAX(epoch) FROM profiles WHERE user_id = ?), 0) AS profile_epoch,
       COALESCE((SELECT MAX(version) FROM profile_keyrings WHERE user_id = ?), 0) AS version`

// guardSQL: the keyring is at the version the writer expected, and the profile's
// epoch is the one it was sealed for. Read in the commit, so two writes cannot
// both pass it.
const guardSQL = `(SELECT COALESCE(MAX(version), 0) FROM profile_keyrings WHERE user_id = ?) = ?
  AND (SELECT COALESCE(MAX(epoch), 0) FROM profiles WHERE user_id = ?) = ?`

// refusedSQL: the guard's refusal, built from the state it was refused on, the
// failing fact under its own name (the keyring's version first).
const refusedSQL = `json_object('result', NULL, 'error', json_object(
	'code', 'CONFLICT',
	'message', CASE WHEN (SELECT COALESCE(MAX(version), 0) FROM profile_keyrings WHERE user_id = ?) != ?
	                THEN 'keyring_version' ELSE 'keyring_epoch' END,
	'retryable', json('false'),
	'details', json_object(
	  'reason', CASE WHEN (SELECT COALESCE(MAX(version), 0) FROM profile_keyrings WHERE user_id = ?) != ?
	                 THEN 'keyring_version' ELSE 'keyring_epoch' END,
	  'current_version', (SELECT COALESCE(MAX(version), 0) FROM profile_keyrings WHERE user_id = ?),
	  'current_epoch', (SELECT COALESCE(MAX(epoch), 0) FROM profiles WHERE user_id = ?))))`

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.UserID == "" || req.Ciphertext == "" {
		oh.AckError("VALIDATION_FAILED", "user_id and ciphertext required", false)
		return
	}
	if req.ExpectedVersion == nil || *req.ExpectedVersion < 0 {
		oh.AckReason("VALIDATION_FAILED", "expected_version_required", false, nil)
		return
	}
	if req.Epoch < 1 || req.Epoch > maxEpoch {
		oh.AckReason("VALIDATION_FAILED", oh.ProfileRefusedEpochOutOfRange, false, nil)
		return
	}
	// The suite is refused BY NAME, never as a decrypt error: it is a fact about
	// this build, not about the ciphertext.
	if reason := oh.KeyringRefusal(req.Suite, req.Ciphertext); reason != "" {
		oh.AckReason("VALIDATION_FAILED", reason, false, nil)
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

	// Right after auth: a publish that landed and is sent again is
	// answered as it was.
	w, done := oh.BeginWrite("keyring.publish", caller, req.Nonce, requestKey{req.UserID, req.Nonce})
	if done {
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

	// Where things stand, read before the commit so a stale writer is told the
	// numbers without opening a transaction; the commit's guard is what decides.
	var cur []current
	if !oh.DBQueryInto(readCurrentSQL, []interface{}{req.UserID, req.UserID}, &cur) || len(cur) != 1 {
		oh.AckError("STORAGE_ERROR", "could not read the stored keyring", true)
		return
	}
	if cur[0].Version != *req.ExpectedVersion {
		oh.AckReason("CONFLICT", oh.ReasonKeyringVersion, false, map[string]interface{}{
			"current_version": cur[0].Version, "current_epoch": cur[0].ProfileEpoch})
		return
	}
	if cur[0].ProfileEpoch != req.Epoch {
		oh.AckReason("CONFLICT", oh.ReasonKeyringEpoch, false, map[string]interface{}{
			"current_version": cur[0].Version, "current_epoch": cur[0].ProfileEpoch})
		return
	}

	version := *req.ExpectedVersion + 1
	home := "user/" + req.UserID + "/profile"
	applied := w.Applied()
	change := []oh.DBOp{oh.KeyringUpsertOp(applied, req.UserID, req.Epoch, version, req.Suite, req.Ciphertext)}
	eventData := map[string]interface{}{
		"user_id":          req.UserID,
		"epoch":            req.Epoch,
		"version":          version,
		"server_timestamp": oh.NowMillis(),
	}
	ids := map[string]string{"user_id": req.UserID}
	w.Commit(oh.Write{
		Home: home,
		Guard: oh.Cond{SQL: guardSQL, Args: []interface{}{
			req.UserID, *req.ExpectedVersion, req.UserID, req.Epoch}},
		Change: change,
		Event:  w.Event(home, "keyring.updated", eventData, ids, 0),
	}, oh.Done(map[string]interface{}{"version": version}),
		oh.RefusedFrom(refusedSQL, req.UserID, *req.ExpectedVersion, req.UserID, *req.ExpectedVersion,
			req.UserID, req.UserID))
}
