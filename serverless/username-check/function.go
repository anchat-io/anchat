// username-check — handler for `username.check`. Public endpoint used during
// signup and by the settings editor to ask whether a username may be taken.
// Answers {"status": "available" | "granted" | "taken" | "reserved",
// "available": status is available or granted}.
//
// Unauthenticated by design — anyone can probe. The actual user creation
// (`user.create`) and rename (`username.set`) re-verify everything inside their
// own commits, so a race here is harmless.
//
// ANSWERED FROM THE TAG. The server
// holds no readable username: the typed name is normalised, tagged under the
// directory key (derived from the namespace's pepper, introvoprf.DirectoryTagOf)
// and compared with `users.username_tag`. This is the one place an UNAUTHENTICATED
// caller can learn that a name exists — inherent to unique handles, accepted;
// the control is the gateway's per-source rate limit, not secrecy.
//
// CALLER-BLIND FOR EVERY CALLER BUT A GRANT'S HOLDER. A name
// the operator holds answers `reserved` — to an anonymous caller always, and to
// any caller whose account holds no grant for it. It answers `granted` ONLY when
// the request carries a verified JWT subject whose ACCOUNT holds a live grant
// for this name: the holder learns its own grant and nothing else, and nobody
// learns who holds one or whether one exists. `taken` (an account holds the
// name) is said before either.
package main

import (
	"strings"

	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

type request struct {
	Username string `json:"username"`
}

type response struct {
	Status    string `json:"status"`
	Available bool   `json:"available"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	uname := strings.TrimSpace(req.Username)
	if uname == "" {
		oh.AckError("VALIDATION_FAILED", "username is required", false)
		return
	}
	// A name outside the username rule is not a name anyone can hold: the
	// signup screen greys out Continue for it as for a taken one.
	norm, err := oh.NormalizeUsername(uname)
	if err != nil {
		oh.AckError("VALIDATION_FAILED", "username must be a letter followed by letters, digits or underscores, 1-32 characters", false)
		return
	}
	pepper, ok := oh.AckPepperOrFail("username-check")
	if !ok {
		return
	}
	tag, err := introvoprf.DirectoryTagOf(pepper, introvoprf.FormUsername, norm)
	if err != nil {
		oh.AckError("SERVER_ERROR", "could not tag the username", false)
		return
	}

	var rows []struct {
		C int `json:"c"`
	}
	// Check ANY row (NOT just is_active = 1) so this live result matches what
	// user.create actually enforces. user.create rejects a username held by ANY
	// row — including a pending (is_active=0) signup that reserves the name — so
	// filtering on is_active=1 here made the checker report "available" for a
	// name that create then rejected as "taken" (the user only found out on
	// Continue). Keep the two queries in lockstep. Abandoned pending signups are
	// freed by prune-pending-users after the reservation window.
	// A read that failed is said, never answered as "available".
	if !oh.DBQueryInto(
		`SELECT 1 AS c FROM users
		 WHERE username_tag = ?
		 LIMIT 1`,
		[]interface{}{tag},
		&rows,
	) {
		oh.AckError("STORAGE_ERROR", "username lookup failed", true)
		return
	}
	if len(rows) > 0 {
		oh.AckOk(response{Status: "taken", Available: false})
		return
	}
	// A reserved name reads as reserved here, so the screen greys out Continue
	// instead of letting the user type a name, tap, and be told no —
	// unless the caller's own account holds a grant for it. Keep this in lockstep
	// with user-create and username-set, which are the real gate
	// (oramahost/reservednames.go): the whole reason this function exists is that
	// the two disagreeing is what makes a checker lie. A read that failed is
	// said, never answered "available".
	// The caller's account, for a caller signed in: a grant is an account's.
	caller, ok := oh.IdentityUserID(oh.GetCallerJwtSubject())
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read the caller's account", true)
		return
	}
	reservation, ok := oh.NameReservation(oh.NameClaim{Name: norm, Key: tag, Kind: oh.NameKindUsername, UserID: caller})
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read whether the username is reserved", true)
		return
	}
	label := reservation.Label()
	oh.AckOk(response{Status: label, Available: reservation != oh.NameReserved})
}
