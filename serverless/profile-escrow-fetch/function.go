// profile-escrow-fetch — handler for `profile.escrow-fetch`. Serves the account's PROFILE-ROOT
// ESCROW to the account's own active devices (protocol P6;
// oramahost/profileescrow.go). The server cannot read it: it is the root of one profile epoch
// sealed to the recovery key's escrow key, which only the recovery words open (with the seed).
//
// WHO: the account itself, finished, from an ACTIVE device of the session: the gate of
// `keyring.fetch`. Any other id is refused. A pending session — the recovering device during
// its 24 hours included — is refused by the router (the op is not open to pending devices): a
// holder of the seed and the words whose recovery the owner cancels must leave with nothing, so
// the escrow is read only after `recovery.complete` has made the device a member.
//
// ONE STATEMENT reads the escrow row, the profile's position AND the stored `full` blob, on the
// leader-routed read: the escrow, the epoch and the blob the device proves the root
// against are of one moment, so a disagreement between them is a row no writer makes, never two
// reads racing a rotation. The blob's `signer_evidence` (a signer revoked since, or listed and lapsed)
// rides with it, and so does the stored `card` blob of the same row: a removal's commitment is the
// digest of the PAIR (`profilePairDigest`), so the device hashes the card beside
// the full blob it proves the root against (it never opens it).
//
//	Request:  { user_id }
//	Response: { status: "none", profile_epoch, profile_version, full_blob?, card_blob?,
//	            signer_evidence? }
//	        | { status: "ok", epoch, suite, sealed, profile_epoch, profile_version, full_blob,
//	            card_blob, signer_evidence? }
//
// `full_blob` and `card_blob` are both present or both absent (one row holds them).
//
// "none" (no escrow row) is an answer, not an error; `profile_epoch` 0 says the account never
// published (nothing was lost), ≥ 1 that it published without an escrow.
//
// BUDGET: 30 reads an hour per account (it is read once per recovery; the bound only stops a
// loop), in user_lookups under its own key.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	UserID string `json:"user_id"`
}

type escrowRow struct {
	ProfileEpoch   int64   `json:"profile_epoch"`
	ProfileVersion int64   `json:"profile_version"`
	FullBlob       *string `json:"full_blob"`
	CardBlob       *string `json:"card_blob"`
	Epoch          *int64  `json:"epoch"`
	Suite          *int64  `json:"suite"`
	Sealed         *string `json:"sealed"`
}

// readSQL: the account's profile position (0, 0 when it never published) and its escrow row
// (NULLs when none), in one read. Exactly one row, whatever is stored.
const readSQL = `SELECT COALESCE((SELECT p.epoch FROM profiles p WHERE p.user_id = ?), 0) AS profile_epoch,
       COALESCE((SELECT p.version FROM profiles p WHERE p.user_id = ?), 0) AS profile_version,
       (SELECT p.full_blob FROM profiles p WHERE p.user_id = ?) AS full_blob,
       (SELECT p.card_blob FROM profiles p WHERE p.user_id = ?) AS card_blob,
       e.epoch AS epoch, e.suite AS suite, e.sealed AS sealed
  FROM (SELECT ? AS user_id) AS a
  LEFT JOIN profile_escrows e ON e.user_id = a.user_id`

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
	if !oh.AckEscrowFetchBudgetSpent(caller) {
		return
	}

	var rows []escrowRow
	if !oh.DBQueryInto(readSQL, []interface{}{req.UserID, req.UserID, req.UserID, req.UserID, req.UserID}, &rows) || len(rows) != 1 {
		oh.AckError("STORAGE_ERROR", "could not read the escrow", true)
		return
	}
	r := rows[0]
	out := map[string]interface{}{"profile_epoch": r.ProfileEpoch, "profile_version": r.ProfileVersion}
	if (r.FullBlob == nil) != (r.CardBlob == nil) {
		// One row holds both: a row with one is no profile any writer stores.
		oh.AckError("STORAGE_ERROR", "the stored profile holds one blob of its pair", false)
		return
	}
	if r.FullBlob != nil {
		out["full_blob"] = *r.FullBlob
		out["card_blob"] = *r.CardBlob
		evidence, ok := oh.ProfileSignerEvidence(map[string]string{req.UserID: *r.FullBlob})
		if !ok {
			oh.AckError("STORAGE_ERROR", "could not read the profile's signer", true)
			return
		}
		if ev, has := evidence[req.UserID]; has {
			out["signer_evidence"] = ev
		}
	}
	if r.Epoch == nil || r.Suite == nil || r.Sealed == nil {
		out["status"] = "none"
		oh.AckOk(out)
		return
	}
	out["status"], out["epoch"], out["suite"], out["sealed"] = "ok", *r.Epoch, *r.Suite, *r.Sealed
	oh.AckOk(out)
}
