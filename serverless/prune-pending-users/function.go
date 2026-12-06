// prune-pending-users — cron-trigger function. Cleans up orphaned signups:
// users that called user.create but never reached user.finalize (i.e.
// abandoned signup before mnemonic verification). PENDING users have
// is_active=0; finalize flips that to 1.
//
// What gets deleted (cascade, one transaction, children first):
//   - wallets linked to those user_ids
//   - profiles (the two ciphertexts) of those user_ids — a profile is
//     published only by a finished account, so a row here is a profile whose
//     account was un-finished by hand; the child goes before its parent anyway
//   - profile_keyrings (the own-device keyring) of those user_ids, for
//     the same reason: written only by a finished account, a child all the same
//   - profile_escrows (the profile-root escrow) of those user_ids, for
//     the same reason: written only with a published profile, a child all the same
//   - profile_signer_keys (the public keys of the device that signed the profile)
//   - users rows themselves
//
// What is NEVER deleted here: a VANISHED account. Its row is `is_active = 0`
// too, with `deleted_at` set, and it is the durable tombstone users-reconcile
// and account-vanish-fanout read. Every statement of the
// cascade carries the one shared predicate, `pendingWhere`.
//
// What stays (not handled here):
//   - IPFS blobs of an avatar — an abandoned signup has none (it publishes no
//     profile), so nothing is left on the pinset.
//
// Cutoff: 24h. Long enough that a user who walks away mid-signup and resumes
// later in the day still gets the resume path; short enough that abandoned
// signups don't squat the database for weeks.
//
// Time source: cutoff is computed SERVER-SIDE via SQLite's `strftime('now')`.
// Tinygo's `time.Now()` in wasm returns a frozen build-time value,
// so any Go-computed cutoff would be in the deep past and the prune would
// silently delete nothing. RQLite/SQLite has the real clock, use it.
package main

import (
	oh "anchat/serverless/oramahost"
)

// strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day') matches the ISO-8601 format
// user.create writes to created_at — the server's own clock, so
// a client can no longer date its signup out of reach. ISO-8601 with
// millisecond precision sorts lexicographically, so `<` works as expected.
const cutoffExpr = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day')`

// An abandoned signup: never finished, and never an account that was. A
// VANISHED account is `is_active = 0` too, with `deleted_at` set — its row is
// the tombstone that keeps its public user_id from being signed up again
// (user-create refuses an id that exists), and devices that never saw the
// vanish from showing a new owner's name over its old messages.
const pendingWhere = `is_active = 0 AND deleted_at IS NULL AND created_at < ` + cutoffExpr

const (
	pruneWalletsSQL = `DELETE FROM wallets
		 WHERE user_id IN (SELECT user_id FROM users WHERE ` + pendingWhere + `)`
	pruneProfilesSQL = `DELETE FROM profiles
		 WHERE user_id IN (SELECT user_id FROM users WHERE ` + pendingWhere + `)`
	pruneKeyringsSQL = `DELETE FROM profile_keyrings
		 WHERE user_id IN (SELECT user_id FROM users WHERE ` + pendingWhere + `)`
	pruneEscrowsSQL = `DELETE FROM profile_escrows
		 WHERE user_id IN (SELECT user_id FROM users WHERE ` + pendingWhere + `)`
	pruneSignerKeysSQL = `DELETE FROM profile_signer_keys
		 WHERE user_id IN (SELECT user_id FROM users WHERE ` + pendingWhere + `)`
	pruneUsersSQL = `DELETE FROM users WHERE ` + pendingWhere
)

func main() {
	// ONE transaction, children first (wallets, profiles, keyrings, escrows), then the users rows:
	// either all six statements land or none does. Run as separate
	// statements, a signup finalised between them left an ACTIVE account with
	// its wallets gone; and a failure after the first left wallet-less
	// pending rows for the next run to find. The predicate is evaluated inside
	// the one commit, so an account that finishes (user.finalize) is either
	// finished before it — and neither statement touches it — or after it, and
	// finalize then finds no row and answers NOT_FOUND.
	//
	// The wallets, profiles and keyrings statements select THROUGH the users rows, so they
	// have to run before the users statement: reversed, they would find nothing
	// to delete.
	res, err := oh.DBTransaction(pruneStatements())
	if err != nil {
		oh.AckDBError("could not prune pending signups", err)
		return
	}
	if len(res.Results) != 6 {
		oh.AckError("STORAGE_ERROR", "the prune did not answer every statement", true)
		return
	}
	oh.AckOk(map[string]interface{}{
		"deleted_wallets":     res.Results[0].RowsAffected,
		"deleted_profiles":    res.Results[1].RowsAffected,
		"deleted_keyrings":    res.Results[2].RowsAffected,
		"deleted_escrows":     res.Results[3].RowsAffected,
		"deleted_signer_keys": res.Results[4].RowsAffected,
		"deleted_users":       res.Results[5].RowsAffected,
	})
}

// pruneStatements is the cascade, in the order it must run.
func pruneStatements() []oh.DBOp {
	return []oh.DBOp{
		oh.Exec(pruneWalletsSQL),
		oh.Exec(pruneProfilesSQL),
		oh.Exec(pruneKeyringsSQL),
		oh.Exec(pruneEscrowsSQL),
		oh.Exec(pruneSignerKeysSQL),
		oh.Exec(pruneUsersSQL),
	}
}
