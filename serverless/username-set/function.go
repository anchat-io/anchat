// username-set — handler for `username.set`. Replaces the account's username
// TAG. The readable name
// travels in the encrypted profile (`profile.publish`); this is the one place
// the server sees a name, inside this request, and what it keeps is the keyed
// tag (oramahost/usertag.go).
//
// A RENAME IS PAID-ONLY, as `user-profile.update` gated it: Premium or VIP
// (server-authoritative; the client gate is only UX). Signup does not come here:
// `user.create` tags the first name itself.
//
// WHAT THE SERVER CHECKS, BECAUSE ONLY IT CAN. The name must match the username
// rule, must not be reserved (held by the operator — checked on the NORMALISED
// name BEFORE hashing, because a tag cannot be checked afterwards; a held name
// is taken only with a grant the operator gave this account, consumed in the
// commit), and must not be taken (the unique index
// on the tag is the final word: a name claimed between the check and the commit
// fails the commit and is answered as the check answers it).
//
// THE REQUEST RECORD HOLDS NO NAME. The record's digest covers the account and
// the nonce only: a digest of the whole request would be the SHA-256 of a
// low-entropy name, which a dump could test candidates against without the
// pepper. A retry of a rename that landed is answered as it was.
//
// No event: the owner's devices learn the new handle from the profile they
// publish beside this call, and no peer learns anything from the tag.
package main

import (
	"strings"

	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

type request struct {
	UserID   string `json:"user_id"`
	Nonce    string `json:"nonce"`
	Username string `json:"username"`
}

// requestKey is what a retry must repeat: the account and the nonce, never the
// name.
type requestKey struct {
	UserID string `json:"user_id"`
	Nonce  string `json:"nonce"`
}

const takenSQL = `SELECT user_id FROM users WHERE username_tag = ? AND user_id != ? LIMIT 1`

const setSQL = `UPDATE users SET username_tag = ? WHERE user_id = ? AND deleted_at IS NULL`

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.UserID == "" || req.Username == "" {
		oh.AckError("VALIDATION_FAILED", "user_id and username required", false)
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

	w, done := oh.BeginWrite("username.set", caller, req.Nonce, requestKey{req.UserID, req.Nonce})
	if done {
		return
	}

	// A rename is a paid feature; enforced here so a modified client cannot
	// bypass the lock. Read strictly: a tier read that failed
	// is said, retryable — never a final TIER_GATE for a paying account.
	tier, ok := oh.ResolveTierStrict(req.UserID)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read the account's tier", true)
		return
	}
	if !oh.RequiresPaidTier(tier) {
		oh.AckError("TIER_GATE", "this change requires Premium or VIP", false)
		return
	}

	norm, err := oh.NormalizeUsername(strings.TrimSpace(req.Username))
	if err != nil {
		oh.AckReason("VALIDATION_FAILED", "username_invalid", false, nil)
		return
	}
	pepper, ok := oh.AckPepperOrFail("username-set")
	if !ok {
		return
	}
	tag, err := introvoprf.DirectoryTagOf(pepper, introvoprf.FormUsername, norm)
	if err != nil {
		oh.AckError("SERVER_ERROR", "could not tag the username", false)
		return
	}
	// Reserved names, on the normalised name: a name the operator
	// holds, unless it granted this account the name, found by its tag
	// (oramahost/reservednames.go). A read that failed is said,
	// never "free".
	claim := oh.NameClaim{Name: norm, Key: tag, Kind: oh.NameKindUsername, UserID: caller}
	reservation, ok := oh.NameReservation(claim)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read whether the username is reserved", true)
		return
	}
	if reservation == oh.NameReserved {
		oh.AckError("AUTH_FORBIDDEN", "this username is reserved", false)
		return
	}

	var rows []struct {
		UserID string `json:"user_id"`
	}
	if !oh.DBQueryInto(takenSQL, []interface{}{tag, req.UserID}, &rows) {
		oh.AckError("STORAGE_ERROR", "username lookup failed", true)
		return
	}
	if len(rows) > 0 {
		oh.AckError("CONFLICT", "username already taken", false)
		return
	}

	applied := w.Applied()
	// The reservation judged again in the commit, a grant consumed there
	// (oh.NameClaimOps, Change[0] and [1]), then the rename.
	change := oh.NameClaimOps(claim, applied)
	change = append(change, oh.Exec(setSQL+` AND `+applied.SQL, append([]interface{}{tag, req.UserID}, applied.Args...)...))
	w.Commit(oh.Write{
		Change: change,
		Taken: func(at int) bool {
			if at == 0 {
				// Held, or its grant revoked or spent, since the read above.
				oh.AckReason("AUTH_FORBIDDEN", oh.ReasonNameReserved, false, nil)
				return true
			}
			// The unique index on the tag: another account took the name
			// between the check and this commit. Nothing was committed.
			oh.AckError("CONFLICT", "username already taken", false)
			return true
		},
	}, oh.Done(nil), oh.Unguarded())
}
