package oramahost

import "fmt"

// UserRowState is whether an account's `users` row exists. It is NOT a tier,
// an activity state or a vanish flag: a vanished account keeps its row (the
// tombstone, `deleted_at` set), so "present" says nothing about the account
// being alive.
//
// Its zero value is neither answer, so a caller that forgets to check the
// error cannot mistake "not read" for "missing" — which, for a destructive job,
// is the difference between keeping a paying member's media and reclaiming it.
type UserRowState int

const (
	// UserRowPresent — the read succeeded and found the row.
	UserRowPresent UserRowState = iota + 1
	// UserRowMissing — the read succeeded and the row is not there: deleted,
	// or never existed. An answer, not a failure.
	UserRowMissing
)

// userRowSQL — one primary-key read, default (leader-routed) consistency: a
// lagging follower must not report a row that exists as missing.
const userRowSQL = `SELECT 1 AS present FROM users WHERE user_id = ? LIMIT 1`

// ReadUserRowState tells "the owner's users row is missing" apart from "the
// read failed", which ResolveTierStrict deliberately collapses into one
// ok=false (it fails closed for every destructive caller, and stays that way).
//
// A non-nil error means the question was NOT answered — a failed or malformed
// read, an empty id — and the caller must keep whatever it was about to
// destroy. UserRowMissing is returned only for a read that succeeded with no
// row.
func ReadUserRowState(userID string) (UserRowState, error) {
	if userID == "" {
		return 0, fmt.Errorf("user row state: empty user id")
	}
	var rows []struct {
		Present int `json:"present"`
	}
	if err := DBQueryV2(userRowSQL, []interface{}{userID}, &rows); err != nil {
		return 0, err
	}
	if len(rows) == 0 {
		return UserRowMissing, nil
	}
	return UserRowPresent, nil
}
