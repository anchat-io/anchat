package oramahost

import "fmt"

// THE BUDGETS KEPT IN user_lookups (table of
// migration 0151).
//
// The table began as the budget of `user.lookup`, an authenticated search that
// told the server who looked for whom; it is deleted, and a
// lookup is now anonymous, paid with a lookup token (oramahost/directory.go).
// What stays is the engine every other per-key budget runs on: rows of
// (caller_user_id = a key, looked_up_at), counted and recorded in one
// statement over a rolling hour and day (spendBudget), and the wait a refusal
// names (retryAfterFor). Each budget keys its rows with a prefix of its own
// (`self-revoke:`, `gift:`, `dep:` …), and its figures live beside it.

const (
	userLookupHourMs = int64(60 * 60 * 1000)
	userLookupDayMs  = int64(24 * 60 * 60 * 1000)
)

// userLookupPruneSQL ends the caller's rows older than the longest window, in
// the commit that records the next one.
const userLookupPruneSQL = `DELETE FROM user_lookups WHERE caller_user_id = ? AND looked_up_at <= ?`

// userLookupSpendSQL records one lookup if, and only if, both windows still have
// a slot. COUNTING AND RECORDING ARE THIS ONE STATEMENT: Orama applies a
// transaction as one Raft entry, so two lookups in parallel are applied one
// after the other and the second counts the first. rows_affected 1 is "spent",
// 0 is "over budget" — no read-then-write gap in which both take the last slot.
const userLookupSpendSQL = `INSERT INTO user_lookups (caller_user_id, looked_up_at)
 SELECT ?, ?
  WHERE (SELECT COUNT(*) FROM user_lookups WHERE caller_user_id = ? AND looked_up_at > ?) < ?
    AND (SELECT COUNT(*) FROM user_lookups WHERE caller_user_id = ? AND looked_up_at > ?) < ?`

// The two reads that turn a refusal into `retry_after`: the caller's lookups
// inside the day, oldest first, and the hourly figure.
const (
	userLookupStampsSQL    = `SELECT looked_up_at FROM user_lookups WHERE caller_user_id = ? AND looked_up_at > ? ORDER BY looked_up_at ASC`
	userLookupHourLimitRow = `SELECT ? AS hour_limit`
)

// spendBudget is the one implementation of "count and record in one
// statement": prune the key's rows older than the longest window, run `spend`
// (an INSERT ... SELECT ... WHERE both windows have a slot), and on a refusal
// read what it takes to get back under. `key` is the caller_user_id the rows
// are recorded under.
func spendBudget(key, spendSQL string, spendArgs []interface{}, limitRow string,
	limitArgs []interface{}, dayLimit int, now int64) (retryAfter int, allowed bool, err error) {
	res, err := DBTransaction([]DBOp{
		Exec(userLookupPruneSQL, key, now-userLookupDayMs),
		Exec(spendSQL, spendArgs...),
	})
	if err != nil {
		return 0, false, err
	}
	// Two statements, two answers. A short envelope is not "over budget": that
	// would turn a lost answer into a refusal the caller can never get past.
	if len(res.Results) != 2 {
		return 0, false, &DBError{Op: "user_lookup_budget", Code: DBCodeMalformedEnvelope,
			Message: fmt.Sprintf("want 2 results, got %d", len(res.Results))}
	}
	switch res.Results[1].RowsAffected {
	case 1:
		return 0, true, nil
	case 0:
	default:
		return 0, false, &DBError{Op: "user_lookup_budget", Code: DBCodeMalformedEnvelope,
			Message: fmt.Sprintf("a lookup recorded %d rows", res.Results[1].RowsAffected)}
	}

	// Over budget. What it takes to get back under is read from the rows the
	// caller holds; the leader answers (the default), because the refusal is
	// about rows just counted.
	var stamps []struct {
		At int64 `json:"looked_up_at"`
	}
	var limit []struct {
		N int `json:"hour_limit"`
	}
	if err := DBQueryBatchInto([]DBOp{
		Query(userLookupStampsSQL, key, now-userLookupDayMs),
		Query(limitRow, limitArgs...),
	}, []interface{}{&stamps, &limit}); err != nil {
		return 0, false, err
	}
	if len(limit) != 1 || limit[0].N < 1 {
		return 0, false, &DBError{Op: "user_lookup_budget", Code: DBCodeMalformedEnvelope,
			Message: fmt.Sprintf("want one hourly figure of at least 1, got %v", limit)}
	}
	at := make([]int64, len(stamps))
	for i, s := range stamps {
		at[i] = s.At
	}
	return retryAfterFor(at, now, limit[0].N, dayLimit), false, nil
}

// retryAfterFor: seconds until a key holding `stamps` (the milliseconds of its
// rows, oldest first) is under both limits again. A window with n rows and a
// limit L needs n-L+1 of its oldest to leave, so the wait is until the
// (n-L+1)th oldest is a full window old; the key needs both windows clear, so
// the longer wait counts. A row is counted while `at > now - window`, hence it
// leaves at `at + window`. At least 1: a refusal never says "retry now".
// hourLimit is at least 1 (spendBudget refuses to ask otherwise).
func retryAfterFor(stamps []int64, now int64, hourLimit, dayLimit int) int {
	waitMs := int64(0)
	var inHour []int64
	for _, at := range stamps {
		if at > now-userLookupHourMs {
			inHour = append(inHour, at)
		}
	}
	if len(inHour) >= hourLimit {
		if w := inHour[len(inHour)-hourLimit] + userLookupHourMs - now; w > waitMs {
			waitMs = w
		}
	}
	var inDay []int64
	for _, at := range stamps {
		if at > now-userLookupDayMs {
			inDay = append(inDay, at)
		}
	}
	if len(inDay) >= dayLimit {
		if w := inDay[len(inDay)-dayLimit] + userLookupDayMs - now; w > waitMs {
			waitMs = w
		}
	}
	secs := int((waitMs + 999) / 1000)
	if secs < 1 {
		return 1
	}
	return secs
}

func ackBudget(context, reason string, retryAfter int, allowed bool, err error) bool {
	if err != nil {
		AckDBError(context, err)
		return false
	}
	if !allowed {
		AckReason("RATE_LIMITED", reason, true, map[string]interface{}{"retry_after": retryAfter})
		return false
	}
	return true
}

// THE SELF-REMOVAL BUDGET. `device.revoke-self` is
// public: a phone that forgot an account sends it with no session at all, so
// the account it names is the only thing to charge. Generous for an honest
// phone (one Forget sends one link, and its retries come at launches and
// reconnections), a ceiling on anyone sending links for an account they do not
// hold. Starting values, configuration, not protocol.
const (
	SelfRevokesPerHour = 10
	selfRevokesPerDay  = 50
)

// ReasonSelfRevokeBudget — the reason of a RATE_LIMITED `device.revoke-self`,
// with `retry_after` (seconds) in the details. Retryable: the phone keeps the
// link it owes and sends it again later.
const ReasonSelfRevokeBudget = "self_revoke_budget"

// selfRevokeRowKey: the budget lives in the lookup table under a key of its
// own (user ids are UUIDs, so no id spells the prefix).
func selfRevokeRowKey(userID string) string { return "self-revoke:" + userID }

// SelfRevokeBudgetRowKey is the caller_user_id the self-removal budget's rows
// carry, for the vanish that deletes them with the account.
func SelfRevokeBudgetRowKey(userID string) string { return selfRevokeRowKey(userID) }

// AckSelfRevokeBudgetSpent charges one `device.revoke-self` to the account it
// names and reports true when the call may go on; over budget it has answered
// RATE_LIMITED with `retry_after`, a host failure as one.
func AckSelfRevokeBudgetSpent(userID string) bool {
	now := NowMillis()
	key := selfRevokeRowKey(userID)
	args := []interface{}{key, now, key, now - userLookupHourMs, SelfRevokesPerHour,
		key, now - userLookupDayMs, selfRevokesPerDay}
	retryAfter, allowed, err := spendBudget(key, userLookupSpendSQL, args, userLookupHourLimitRow,
		[]interface{}{SelfRevokesPerHour}, selfRevokesPerDay, now)
	return ackBudget("device-revoke-self: step:budget_failed", ReasonSelfRevokeBudget, retryAfter, allowed, err)
}

// THE NFT SCAN'S BUDGETS. `nft-verify`
// relays one `searchAssets` to Helius under the namespace's paid key — the key
// payment settlement and the NFT tier reconcile verify with. It runs during
// onboarding, right after sign-in and before the account exists, so what it can
// charge is the signed-in wallet (the session's JWT subject). A wallet is a free
// keypair, so a budget per wallet alone gave each fresh keypair its own day of
// scans on that key. Two bounds a fresh keypair cannot multiply:
//
//  1. per wallet, the honest need and no more: two collections, asked at most
//     twice, and the Settings reset — 8 an hour, 16 a day;
//  2. on top of it, a scan by a wallet with no FINISHED account is charged to
//     one namespace-wide pool (NFTVerifyUnfinishedPoolKey, 600 an hour): a farm
//     of keypairs shares one pool and cannot take the Helius key from payments.
//     A finished account's scan is charged to its account's Helius budget
//     (RelayHelius, the budget rpc-solana and rpc-solana-http spend) instead,
//     never to the pool, so a drained pool never stops a member's reset.
//
// Not chosen: a budget per address (get_request_info's visitor id) — an
// address-derived identifier at rest beside minute stamps, and behind Tor every
// user shares an exit. Starting values, configuration, not protocol.
const (
	NFTVerifyRequestsPerHour = 8
	nftVerifyRequestsPerDay  = 16
	// NFTVerifyUnfinishedPoolPerHour: scans by wallets with no finished account,
	// all of them together, in any rolling hour. The day window is the hour's
	// figure over a day: the pool is bounded by the hour.
	NFTVerifyUnfinishedPoolPerHour = 600
	nftVerifyUnfinishedPoolPerDay  = NFTVerifyUnfinishedPoolPerHour * 24
)

// NFTVerifyBudgetKeyPrefix: the per-wallet budget lives in the lookup table
// under the wallet, behind a prefix of its own (no user id or other key spells
// it). A vanish deletes the rows of the account's wallets by it.
const NFTVerifyBudgetKeyPrefix = "nftverify:"

// NFTVerifyUnfinishedPoolKey: the pool's rows. A wallet subject is a base58
// address of 32 characters or more, so no wallet's per-wallet key spells it.
// The stale prune below ends its rows past a day with the wallets'.
const NFTVerifyUnfinishedPoolKey = NFTVerifyBudgetKeyPrefix + "unfinished"

// nftVerifyStalePruneSQL ends, a page at a time, scan stamps of any wallet
// older than the day window: a wallet that never scans again is never pruned
// by its own next spend. The prefix range (`;` follows `:`) reads the lookups'
// index rather than a LIKE. Args: the day's edge, the page.
const nftVerifyStalePruneSQL = `DELETE FROM user_lookups WHERE rowid IN
   (SELECT rowid FROM user_lookups
     WHERE caller_user_id >= 'nftverify:' AND caller_user_id < 'nftverify;' AND looked_up_at <= ? LIMIT ?)`

// nftVerifyStalePrunePage: more than one scan adds (two rows), so stale rows
// cannot outgrow the scans that prune them.
const nftVerifyStalePrunePage = 20

// RawNFTVerifySpent charges one scan by `wallet`: to the wallet's own budget
// AND to the account's Helius budget when the wallet is the finished account
// `accountID`, or to the unfinished pool when `accountID` is "" (no account, or
// one whose signup has not finished) — both or neither, in one statement
// (spendPairSQL: the wallet's unit used to be spent in a
// transaction of its own before the pool's, so a drained pool burnt every
// honest wallet's 8 an hour without one scan relayed). pass is true when it may
// go on; otherwise the proxy answers `status` with `body` (JSON-RPC-shaped like
// RawWalletGate's refusals): 429 RATE_LIMITED with `retry_after` (seconds, until
// both have room) over a budget, 503 STORAGE_ERROR when a budget could not be
// read or written — never "allowed" on a failure.
func RawNFTVerifySpent(wallet, accountID string) (status int, body string, pass bool) {
	own := pairLimit{NFTVerifyBudgetKeyPrefix + wallet, NFTVerifyRequestsPerHour, nftVerifyRequestsPerDay}
	other := pairLimit{NFTVerifyUnfinishedPoolKey, NFTVerifyUnfinishedPoolPerHour, nftVerifyUnfinishedPoolPerDay}
	if accountID != "" {
		other = pairLimit{RelayBudgetRowKey(accountID, RelayHelius), RelayRequestsPerHour, relayRequestsPerDay}
	}
	retryAfter, allowed, err := spendPair(own, other)
	return rawBudgetAnswer("nft-verify", retryAfter, allowed, err)
}

// pairLimit is one key of a pair spend and its two windows' limits.
type pairLimit struct {
	key       string
	hour, day int
}

// spendPairSQL records one row under each of two keys if, and only if, all
// four windows have a slot: two rows or none. SQLite computes an INSERT …
// SELECT that reads its own target table whole before it inserts a row, so the
// counts are those before the statement (spendUnitsSQL's rule).
const spendPairSQL = `INSERT INTO user_lookups (caller_user_id, looked_up_at)
 SELECT k.key, ? FROM (SELECT ? AS key UNION ALL SELECT ?) k
  WHERE (SELECT COUNT(*) FROM user_lookups WHERE caller_user_id = ? AND looked_up_at > ?) < ?
    AND (SELECT COUNT(*) FROM user_lookups WHERE caller_user_id = ? AND looked_up_at > ?) < ?
    AND (SELECT COUNT(*) FROM user_lookups WHERE caller_user_id = ? AND looked_up_at > ?) < ?
    AND (SELECT COUNT(*) FROM user_lookups WHERE caller_user_id = ? AND looked_up_at > ?) < ?`

// spendPair charges one unit to `a` and one to `b`, both or neither, in one
// transaction that also prunes the stale scan stamps (a bounded page
// A wallet that never scans again is never pruned by its own next spend)
// and both keys' rows past the day. The rows record the minute (minuteStamp). Over budget, retryAfter is the seconds until both have room.
func spendPair(a, b pairLimit) (retryAfter int, allowed bool, err error) {
	now := minuteStamp(NowMillis())
	res, err := DBTransaction([]DBOp{
		Exec(nftVerifyStalePruneSQL, now-userLookupDayMs, nftVerifyStalePrunePage),
		Exec(userLookupPruneSQL, a.key, now-userLookupDayMs),
		Exec(userLookupPruneSQL, b.key, now-userLookupDayMs),
		Exec(spendPairSQL, now, a.key, b.key,
			a.key, now-userLookupHourMs, a.hour, a.key, now-userLookupDayMs, a.day,
			b.key, now-userLookupHourMs, b.hour, b.key, now-userLookupDayMs, b.day),
	})
	if err != nil {
		return 0, false, err
	}
	if len(res.Results) != 4 {
		return 0, false, &DBError{Op: "pair_budget", Code: DBCodeMalformedEnvelope,
			Message: fmt.Sprintf("want 4 results, got %d", len(res.Results))}
	}
	switch res.Results[3].RowsAffected {
	case 2:
		return 0, true, nil
	case 0:
	default:
		return 0, false, &DBError{Op: "pair_budget", Code: DBCodeMalformedEnvelope,
			Message: fmt.Sprintf("a pair spend recorded %d rows", res.Results[3].RowsAffected)}
	}
	for _, k := range []pairLimit{a, b} {
		wait, err := budgetRetryAfter(k.key, now, 1, k.hour, k.day)
		if err != nil {
			return 0, false, err
		}
		if wait > retryAfter {
			retryAfter = wait
		}
	}
	return retryAfter, false, nil
}
