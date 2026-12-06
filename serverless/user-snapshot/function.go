// user-snapshot — handler for `user.snapshot`. Returns the account's ids and
// state + linked wallets for a given user_id.
//
// Why this exists: local-first signup writes the users row both on the
// server (via user.create + user.finalize) and locally on the originating
// device. New devices for the SAME wallet (or the same device after a
// local-DB wipe — vanish, app reinstall) end up with no local users row
// for the authenticated user, because the originating user.created event
// is replayed only via the events log within the 7d retention window.
//
// Calling user.snapshot once after sign-in lets the client backfill the
// local row from the canonical server state, regardless of how old the
// account is.
//
// NO PROFILE FIELD: the server holds a person's name,
// bio and avatar only as ciphertext it cannot read, so the snapshot answers the
// account's ids, whether its signup finished, its preferences (the paid-tier
// entitlement the server wrote) and its wallets. The owner's own profile comes
// from `profile.fetch` of itself, with the root key a sibling device holds.
//
// Auth: the caller's JWT wallet must be the requested user_id's Solana
// identity (oh.RequireOwnedUserID).
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	UserID string `json:"user_id"`
}

type walletDTO struct {
	WalletID      string `json:"wallet_id"`
	UserID        string `json:"user_id"`
	ChainType     string `json:"chain_type"`
	WalletAddress string `json:"wallet_address"`
	IsPrimary     int    `json:"is_primary"`
	CreatedAt     string `json:"created_at"`
}

type response struct {
	User    map[string]interface{} `json:"user"`
	Wallets []walletDTO            `json:"wallets"`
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

	// Authorize: the caller's JWT wallet must be req.UserID's Solana identity — a receive address listed on the account proves nothing.
	if _, ok := oh.RequireOwnedUserID(req.UserID); !ok {
		return
	}

	var users []map[string]interface{}
	oh.DBQueryInto(
		`SELECT user_id, is_active, preferences, created_at, updated_at
		 FROM users WHERE user_id = ? LIMIT 1`,
		[]interface{}{req.UserID},
		&users,
	)
	if len(users) == 0 {
		oh.AckError("NOT_FOUND", "user does not exist", false)
		return
	}

	var wallets []walletDTO
	oh.DBQueryInto(
		`SELECT wallet_id, user_id, chain_type, wallet_address,
		        is_primary, created_at
		 FROM wallets WHERE user_id = ?`,
		[]interface{}{req.UserID},
		&wallets,
	)

	oh.AckOk(response{User: users[0], Wallets: wallets})
}
