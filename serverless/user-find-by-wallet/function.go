// user-find-by-wallet — pre-bootstrap RPC used during the login flow.
//
// Returns the account that owns the CALLER'S OWN wallet: the address that
// signed the SIWE challenge (the JWT subject). Read-only.
//
// It used to answer for any address to any signed-in caller,
// so whoever learned a user's wallet outside AnChat — an on-chain payment, an
// exchange, a marketplace — could find the account behind it: the reverse of
// the link Wallet Cloak closes. Login only ever asks about the address that
// signed (private-key import is gone, so an account is registered with the
// address its seed signs with), so another address is refused, not answered.
//
// OPEN TO A PENDING DEVICE. A phone the namespace has yet to admit
// (device policy `function`) signs in with the seed and holds a
// restricted session; this is the first thing the sign-in asks, and the phone
// reaches the join (device.join-request) only by finding its account here. It stays
// the ONLY direct function a pending session reaches
// (tests/specs/pending-device-open-functions.test.ts).
//
// IDS ONLY. The server holds no readable profile any
// more, so there is nothing to withhold from a pending session: the answer is the
// account's id, whether its signup finished and its preferences/creation time for
// an admitted session — never a name, a bio or an avatar. The account picker and
// the join screen show what the DEVICE knows (the registry, the local row); the
// owner's own profile is `profile.fetch` of itself once the device is admitted.
// A pending session is told what sign-in needs, and `profile_withheld: true`
// says the rest was withheld, never absent.
//
// Returns `{ user: null }` when the caller's wallet has no account (not an
// error: login then signs up). Another wallet is AUTH_FORBIDDEN — never the
// same null, which a login would read as "no account here".
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	WalletAddress string `json:"wallet_address"`
	ChainType     string `json:"chain_type"`
}

// signInRow is what a pending session is told: exactly what sign-in needs.
type signInRow struct {
	UserID   string `json:"user_id"`
	IsActive int    `json:"is_active"`
}

type userRow struct {
	UserID      string  `json:"user_id"`
	IsActive    int     `json:"is_active"`
	Preferences *string `json:"preferences"`
	CreatedAt   string  `json:"created_at"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.WalletAddress == "" || req.ChainType == "" {
		oh.AckError("VALIDATION_FAILED", "wallet_address and chain_type required", false)
		return
	}
	// An account is its Solana address (oh.IdentityUserQuery); an EVM
	// or Bitcoin address it lists is a receive address and finds nothing.
	if req.ChainType != "SOL" {
		oh.AckError("VALIDATION_FAILED", "an account is found by its Solana address only", false)
		return
	}

	// This RPC fires during signup BEFORE the caller's wallet is in the
	// `wallets` table, so JwtSubjectUserID() would resolve to "" (no row). The
	// JWT subject itself is the wallet that signed the SIWE challenge — and the
	// only wallet answered for.
	caller := oh.GetCallerJwtSubject()
	if caller == "" {
		oh.AckError("AUTH_REQUIRED", "missing or invalid auth", false)
		return
	}
	// The caller's own wallet only, compared exactly: a Solana address is
	// case-sensitive base58.
	if caller != req.WalletAddress {
		oh.AckError("AUTH_FORBIDDEN", "only the signed-in wallet's own account can be looked up", false)
		return
	}

	// No presence and no activity time. A read that failed is
	// said, never answered as "no account for this wallet" — which a login
	// would take as "sign up".
	if oh.CallerSessionDeviceState() == oh.SessionDevicePending {
		var rows []signInRow
		if !oh.DBQueryInto(
			`SELECT u.user_id, u.is_active
			 FROM users u
			 INNER JOIN wallets w ON u.user_id = w.user_id
			 WHERE w.chain_type = 'SOL' AND w.wallet_address = ? AND w.deleted_at IS NULL
			 LIMIT 1`,
			[]interface{}{req.WalletAddress}, &rows,
		) {
			oh.AckError("STORAGE_ERROR", "user lookup failed", true)
			return
		}
		if len(rows) == 0 {
			oh.AckOk(map[string]interface{}{"user": nil, "profile_withheld": true})
			return
		}
		oh.AckOk(map[string]interface{}{"user": rows[0], "profile_withheld": true})
		return
	}
	var rows []userRow
	if !oh.DBQueryInto(
		`SELECT u.user_id, u.is_active, u.preferences, u.created_at
		 FROM users u
		 INNER JOIN wallets w ON u.user_id = w.user_id
		 WHERE w.chain_type = 'SOL' AND w.wallet_address = ? AND w.deleted_at IS NULL
		 LIMIT 1`,
		[]interface{}{req.WalletAddress}, &rows,
	) {
		oh.AckError("STORAGE_ERROR", "user lookup failed", true)
		return
	}

	if len(rows) == 0 {
		oh.AckOk(map[string]interface{}{"user": nil, "profile_withheld": false})
		return
	}
	oh.AckOk(map[string]interface{}{"user": rows[0], "profile_withheld": false})
}
