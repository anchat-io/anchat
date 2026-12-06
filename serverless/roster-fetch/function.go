// roster-fetch — handler for `roster.fetch`.
//
// Serves a user's highest-version signed device roster. The caller verifies
// `account_sig` locally against the account identity it confirmed via safety
// numbers — this endpoint is a transport, not an authority.
//
// THE ACCOUNT ITSELF, OR A CALLER SHARING A CONVERSATION WITH IT, may fetch a
// roster (oh.KeyAccess). A sender must be able to enumerate
// a recipient's current devices in order to fan out to each of them;
// a stranger polling it learned when the owner had the app open. The roster contains public keys and device identifiers, nothing
// secret. What it does reveal is HOW MANY devices an account has and when that
// changed — a metadata residual left to the transport layer, not
// here.
//
// The response carries the version explicitly so the caller can apply the
// rollback check that makes suppression detectable: a peer caches the highest
// version it has seen and REJECTS anything lower. That check lives on
// the client, because a server asked to enforce it would be asked to enforce
// it against itself.
//
// It also carries `account_public_key` — the anchor that verifies
// `account_sig`, and half of the peer's safety number. Both halves come
// from the same untrusted place, which is fine and is the whole premise: a
// gateway that substitutes the anchor also substitutes the signature and the
// roster verifies perfectly. Only the out-of-band comparison of the safety
// number catches that. Serving them together removes a window in which
// a caller holds one without the other, nothing more.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	UserID string `json:"user_id"`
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

	caller := oh.JwtSubjectUserID()
	if caller == "" {
		oh.AckError("AUTH_REQUIRED", "missing or invalid auth", false)
		return
	}
	// Only the account itself, or a caller sharing a conversation with it
	// (oh.KeyAccess) — before anything is read.
	if oh.AckIfNoKeyAccess(caller, req.UserID) {
		return
	}

	var rows []struct {
		RosterVersion int64  `json:"roster_version"`
		RosterBlob    string `json:"roster_blob"`
		AccountSig    string `json:"account_sig"`
		// The co-signature: with it the client can verify the link
		// and compute H, without it neither.
		Cosig *string `json:"cosig"`
	}
	if !oh.DBQueryInto(
		`SELECT roster_version, roster_blob, account_sig, cosig
		   FROM device_rosters WHERE user_id = ?
		  ORDER BY roster_version DESC LIMIT 1`,
		[]interface{}{req.UserID},
		&rows,
	) {
		oh.AckError("STORAGE_ERROR", "roster lookup failed", true)
		return
	}
	var anchor []struct {
		AccountPublicKey  string `json:"account_public_key"`
		SuccessionVersion int64  `json:"succession_version"`
	}
	if !oh.DBQueryInto(
		`SELECT account_public_key, succession_version
		   FROM account_identities WHERE user_id = ?`,
		[]interface{}{req.UserID},
		&anchor,
	) {
		oh.AckError("STORAGE_ERROR", "account identity lookup failed", true)
		return
	}
	if len(rows) == 0 {
		// No roster means the account has not completed device setup. NOT_FOUND
		// rather than an empty roster: an empty roster is a valid statement
		// ("this account has no devices") and must be SIGNED to mean anything.
		// Synthesising one here would be the gateway asserting membership,
		// which is the exact authority the signed roster takes away from it.
		oh.AckError("NOT_FOUND", "no roster published for that user", false)
		return
	}
	if rows[0].Cosig == nil {
		// Every writer stores one (migration 0072). A link without it is one
		// no client can verify, and serving it with a blank would read as a
		// forgery on every device that fetched it.
		oh.AckError("SERVER_ERROR", "stored roster has no co-signature", false)
		return
	}
	if len(anchor) == 0 {
		// A roster without its anchor cannot be verified by anyone. Returning
		// it anyway would hand the caller a blob it must either trust blindly
		// or discard — and the first of those is what the protocol forbids. The two are
		// written in one transaction, so this state means setup never finished.
		oh.AckError("NOT_FOUND", "no account identity published for that user", false)
		return
	}

	// No join dates and no names, for anyone: `roster.chain` serves those to
	// the owner, from the registration a renewal keeps; this answers only
	// "what is the latest link".
	oh.AckOk(map[string]interface{}{
		"user_id":            req.UserID,
		"roster_version":     rows[0].RosterVersion,
		"roster_blob":        rows[0].RosterBlob,
		"account_sig":        rows[0].AccountSig,
		"cosig":              *rows[0].Cosig,
		"account_public_key": anchor[0].AccountPublicKey,
		"succession_version": anchor[0].SuccessionVersion,
	})
}
