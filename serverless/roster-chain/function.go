// roster-chain — handler for `roster.chain`.
//
// Serves an account's roster links after a version the caller already holds,
// in version order, paged. The caller walks them link by link through the
// chain rule (rosterChain.ts): every link must extend the one before it, be
// co-signed by a device active in it (or by R), and be signed by the pinned
// I_acct. A roster that is merely signed by I_acct is not enough any more —
// I_acct comes from the seed — so a verifier needs the WHOLE path from what
// it holds to the head, not only the head. First contact walks from genesis.
//
// A transport, not an authority: the server serves what it stored, and
// every link is verified on the device against keys it pinned. The server's
// own chain rule only keeps it from storing a link its clients
// would refuse.
//
// THE ACCOUNT ITSELF, OR A CALLER SHARING A CONVERSATION WITH IT, may fetch a
// chain (oh.KeyAccess): a sender must verify a recipient's
// devices to fan out to them, and nobody else needs to watch them change.
// The account itself also gets when each device joined and what it is called
// (`device_joined_at`, `device_names`) — owner-only, and only here
// (`roster.fetch` serves neither), because to anyone else that is a timeline
// of someone replacing their phone. The owner's own-roster review reads
// this call alone.
//
// THE READ IS oramahost's (oh.RosterChainFor): `door.keys`
// serves a contact the same chain through a door. What stays here is this
// path's gate.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	UserID       string `json:"user_id"`
	AfterVersion *int64 `json:"after_version"`
	Limit        int64  `json:"limit"`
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
	// Explicit, never defaulted: "from genesis" is after_version 0, and a
	// missing field is a client bug, not a request for everything.
	if req.AfterVersion == nil || *req.AfterVersion < 0 {
		oh.AckError("VALIDATION_FAILED", "after_version must be a non-negative integer", false)
		return
	}
	if req.Limit < 1 || req.Limit > oh.RosterChainMaxLinks {
		oh.AckError("VALIDATION_FAILED", "limit must be between 1 and 50", false)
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
	result, ok := oh.RosterChainFor(req.UserID, *req.AfterVersion, req.Limit, caller == req.UserID, "roster.chain")
	if !ok {
		return
	}
	oh.AckOk(result)
}
