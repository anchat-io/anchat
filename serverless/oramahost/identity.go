package oramahost

import "regexp"

// WHICH ACCOUNT A SIGNED-IN WALLET IS, decided by its Solana address alone.
//
// An account has one Solana address — the one its seed signs in with, proven
// by the SIWE challenge behind every JWT, written by `user-create` alone — and
// may list EVM and Bitcoin addresses besides. Those are receive addresses for
// transfers: nothing proves who holds them, they are not unique, and they
// decide nothing. Every lookup of an account from a wallet goes through the
// two statements below, so identity, ownership, tier and payouts cannot be
// reached through an address its account never proved.
//
// It used to be any row of `wallets`, matched in any case on any chain. A
// caller could add an address it did not hold to its own account (the
// unchecked `wallet.link`), and every one of those lookups then took that
// address for the account: the Solana address of a seed not yet signed up
// sent its owner into the caller's account, and a public NFT holder's
// address made the caller VIP.
//
// The address is matched exactly: a Solana address is case-sensitive base58,
// and the JWT subject is the address as the gateway verified it.
const (
	identityUserSQL = `SELECT user_id FROM wallets
		 WHERE chain_type = 'SOL' AND wallet_address = ? AND deleted_at IS NULL
		 LIMIT 1`
	ownsIdentitySQL = `SELECT wallet_id FROM wallets
		 WHERE user_id = ? AND chain_type = 'SOL' AND wallet_address = ? AND deleted_at IS NULL
		 LIMIT 1`
	// Whether a wallet is the account `user_id`, and whether its signup
	// finished: one read, where `ownsIdentitySQL` was.
	ownsFinishedIdentitySQL = `SELECT w.wallet_id, COALESCE(u.is_active, 0) AS is_active
		  FROM wallets w JOIN users u ON u.user_id = w.user_id
		 WHERE w.user_id = ? AND w.chain_type = 'SOL' AND w.wallet_address = ?
		   AND w.deleted_at IS NULL
		 LIMIT 1`
	// The account a wallet is, and whether its signup finished: one read, where `identityUserSQL` was.
	finishedIdentitySQL = `SELECT w.user_id, COALESCE(u.is_active, 0) AS is_active
		  FROM wallets w JOIN users u ON u.user_id = w.user_id
		 WHERE w.chain_type = 'SOL' AND w.wallet_address = ? AND w.deleted_at IS NULL
		 LIMIT 1`
)

// ReasonAccountUnfinished — the refusal of a write by an account whose signup
// never finished (`users.is_active` is 0). Its own name: "this account may not
// do this yet" is not "you are not signed in", and the app's outbox waits on
// it rather than dropping the write.
const ReasonAccountUnfinished = "account_unfinished"

// RequireFinishedCaller is the caller check of every write an account owns
// once its signup has finished: the account the JWT's wallet
// is, and only when `is_active` = 1 — the one signal that signup finished
// (user.finalize). An automated client that signs up and never finishes
// writes nothing past signup.
//
// On failure it has answered — AUTH_REQUIRED (no JWT, or a wallet that is no
// account), STORAGE_ERROR (the read failed: retryable, never read as "not
// signed in"), ACCOUNT_UNFINISHED — and the caller returns.
//
// What an unfinished account still needs (signup itself, its device genesis,
// finalize, leaving) does not ask it; `finished_sites_test.go` holds every
// writing function to one side or the other.
func RequireFinishedCaller() (string, bool) {
	userID, outcome := ResolveFinishedCaller()
	switch outcome {
	case CallerFinished:
		return userID, true
	case CallerNoAuth:
		AckError("AUTH_REQUIRED", "missing or invalid auth", false)
	case CallerReadFailed:
		AckError("STORAGE_ERROR", "caller lookup failed", true)
	case CallerUnfinished:
		AckReason("ACCOUNT_UNFINISHED", ReasonAccountUnfinished, false, nil)
	}
	return "", false
}

// CallerOutcome is how a caller check ended. The three failures are different
// facts and keep different names: "not signed in", "could not read" and
// "signup not finished" are never one refusal.
type CallerOutcome int

const (
	CallerFinished CallerOutcome = iota
	CallerNoAuth
	CallerReadFailed
	CallerUnfinished
)

// ResolveFinishedCaller is RequireFinishedCaller without the answer: the check
// for a function that does not speak the Ack envelope (a raw-HTTP proxy, which
// answers with SetHTTPResponse). It answers nothing itself.
func ResolveFinishedCaller() (string, CallerOutcome) {
	wallet := GetCallerJwtSubject()
	if wallet == "" {
		return "", CallerNoAuth
	}
	var rows []struct {
		UserID   string `json:"user_id"`
		IsActive int    `json:"is_active"`
	}
	if !DBQueryInto(finishedIdentitySQL, []interface{}{wallet}, &rows) {
		return "", CallerReadFailed
	}
	if len(rows) == 0 {
		return "", CallerNoAuth
	}
	if rows[0].IsActive != 1 {
		return "", CallerUnfinished
	}
	return rows[0].UserID, CallerFinished
}

// IdentityUserQuery reads the account a signed-in wallet is (a `user_id`
// row, or none), for a caller that reads it inside its own batch.
func IdentityUserQuery(wallet string) DBOp {
	return Query(identityUserSQL, wallet)
}

// OwnsIdentityQuery reads whether a signed-in wallet is the account `userID`
// (a `wallet_id` row, or none), for a caller that reads it inside its own
// batch.
func OwnsIdentityQuery(userID, wallet string) DBOp {
	return Query(ownsIdentitySQL, userID, wallet)
}

// IdentityUserID is the account a signed-in wallet is. ok is false when the
// lookup itself failed; ("", true) is an answer — the wallet is no account.
func IdentityUserID(wallet string) (userID string, ok bool) {
	if wallet == "" {
		return "", true
	}
	var rows []struct {
		UserID string `json:"user_id"`
	}
	if !DBQueryInto(identityUserSQL, []interface{}{wallet}, &rows) {
		return "", false
	}
	if len(rows) == 0 {
		return "", true
	}
	return rows[0].UserID, true
}

// OwnsFinishedIdentityQuery reads whether a signed-in wallet is the account
// `userID`, and whether its signup finished, for a caller that reads it inside
// its own batch (message-create). Pass the result to `AckUnlessFinishedOwner`.
func OwnsFinishedIdentityQuery(userID, wallet string) DBOp {
	return Query(ownsFinishedIdentitySQL, userID, wallet)
}

// AckUnlessFinishedOwner answers for an `OwnsFinishedIdentityQuery` result
// already read, and reports whether to go on: the wallet must be the account,
// and the account finished (`RequireFinishedCaller`, in a batch).
func AckUnlessFinishedOwner(result DBOpResult) bool {
	if result.Error != "" {
		AckError("STORAGE_ERROR", "caller lookup failed", true)
		return false
	}
	if len(result.Rows) == 0 {
		AckError("AUTH_FORBIDDEN", "user_id must match caller", false)
		return false
	}
	if !isOne(result.Rows[0]["is_active"]) {
		AckReason("ACCOUNT_UNFINISHED", ReasonAccountUnfinished, false, nil)
		return false
	}
	return true
}

// isOne reads a batch row's integer: the JSON decoder makes it a float64, and
// any other shape is not 1 — it fails closed, by name, not as a success.
func isOne(v interface{}) bool {
	switch n := v.(type) {
	case float64:
		return n == 1
	case int64:
		return n == 1
	case int:
		return n == 1
	}
	return false
}

// uuidV4Re — a lowercase UUID version 4, variant 10: exactly what the app mints
// for an account and its wallet rows (src/shared/uuid.ts).
var uuidV4Re = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

// IsUUIDv4 — an id a client chose for a NEW account or wallet row. Only this shape: a free-text id could collide with, or pass for,
// a seeded or system row.
func IsUUIDv4(s string) bool { return uuidV4Re.MatchString(s) }
