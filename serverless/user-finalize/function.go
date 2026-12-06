// user-finalize — handler for `user.finalize`. Activates a user that was
// inserted in pending state by `user.create` once the caller has passed the
// final signup verification (mnemonic confirmation).
//
// Until this op fires, the user row carries `is_active=0`, and the username
// is NOT considered "taken" by other concurrent signups. This prevents
// usernames from being squat-locked by abandoned signups.
//
// Auth: caller must own the wallet linked to the target user, enforced by
// oh.RequireOwnedUserID (rejects a missing JWT AND a JWT whose wallet is not
// linked to req.UserID). The legacy `caller != "" && caller != req.UserID`
// gate was an auth BYPASS: an api-key-only caller resolves to
// caller=="" and PASSED the gate, letting anyone holding the bundled namespace
// api-key activate an arbitrary PENDING user. The wallet↔user link that RequireOwnedUserID checks is
// written by user-create in the SAME transaction as the pending user row, so it
// always exists by the time a legitimate owner finalizes.
//
// Idempotent on user_id — calling twice is a no-op.
//
// WHAT FINALIZE PROVES, honestly: only that the caller is
// the account's wallet. Nothing the server can check stands behind "the
// mnemonic was confirmed" — that step is the client's — so a scripted client
// can call it straight after user.create. The writes gated on a finished
// account stop a script that never calls it; the bar for one that does is the namespace's signup cap and app
// attestation, to be required here once it
// exists.
//
// Every read and the write is checked: a failure answers STORAGE_ERROR
// (retryable), never NOT_FOUND or a success that did not happen — the client
// mirrors `is_active = 1` locally on success, and a false success would leave
// it believing a finished account the server still refuses.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	UserID string `json:"user_id"`
}

type response struct {
	UserID    string `json:"user_id"`
	Activated bool   `json:"activated"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.UserID == "" {
		oh.AckError("VALIDATION_FAILED", "user_id is required", false)
		return
	}

	// Auth FIRST: caller must present a JWT whose wallet is linked to
	// req.UserID. RequireOwnedUserID emits the correct AckError (AUTH_REQUIRED
	// for no JWT, AUTH_FORBIDDEN for a non-owning JWT) and returns false —
	// closing the api-key-only bypass. Before the row is read, so a
	// stranger cannot ask which user ids exist.
	if _, ok := oh.RequireOwnedUserID(req.UserID); !ok {
		return
	}

	// Verify the user row exists and find its current state.
	var rows []struct {
		IsActive int `json:"is_active"`
	}
	if !oh.DBQueryInto(
		`SELECT is_active FROM users WHERE user_id = ? LIMIT 1`,
		[]interface{}{req.UserID},
		&rows,
	) {
		oh.AckError("STORAGE_ERROR", "user lookup failed", true)
		return
	}
	if len(rows) == 0 {
		oh.AckError("NOT_FOUND", "user does not exist", false)
		return
	}

	// Already active — idempotent return.
	if rows[0].IsActive == 1 {
		oh.AckOk(response{UserID: req.UserID, Activated: false})
		return
	}

	// Activate. `is_active = 1` is what makes the account visible to others:
	// search and every device filter on it, and nothing else.
	// Guarded in the statement itself: a vanished account (its tombstone row
	// is `is_active = 0` with `deleted_at` set) is never brought back, whatever
	// the read above saw.
	affected, err := oh.DBExecuteV2(
		`UPDATE users SET is_active = 1, status = 'ONLINE', updated_at = ?
		 WHERE user_id = ? AND deleted_at IS NULL`,
		[]interface{}{oh.NowIso(), req.UserID},
	)
	if err != nil {
		oh.AckError("STORAGE_ERROR", "activation failed", true)
		return
	}
	if affected == 0 {
		// Read a moment ago, gone now: vanished in between.
		oh.AckError("NOT_FOUND", "user does not exist", false)
		return
	}

	// The welcome trial is no longer granted here: finalize proves
	// only wallet ownership, so every scripted signup would get Premium. It is
	// granted to an attested app install.
	oh.AckOk(response{UserID: req.UserID, Activated: true})
}
