package oramahost

// THE NFT-RECONCILE BUDGET.
//
// `nft.reconcile` reads the chain through Helius (one DAS search per configured
// collection, up to every collection) on the namespace's paid key. The client
// asks only at facts — the account's boot (once per device per 12 hours, stamped
// at this function's answer), a change of the sign-in wallet's Solana NFT set on
// a settled read (gain or loss; a burst coalesces into the one queued request),
// and the device's own confirmed NFT send — but the server must not trust the
// client's restraint: a modified client looping the op would spend the key for
// every other account. The budget is per ACCOUNT and charges every call that
// passes the caller check and the collections read, before the sign-in wallet
// read and any Helius call.
//
// What an honest account meets: 5 devices booting a few times a day, plus one
// reconcile per change of its NFT set on each device — a handful an hour, a few
// dozen on a day of airdrops. 30 an hour and 120 a day leave several times that
// room and bound a loop to 120 scans a day. Starting values, configuration, not
// protocol: change them here, in one place. The rows are the lookups' table and
// statement under a key of their own (userlookups.go), so no migration.
const (
	// NftReconcilesPerHour: reconciles an account may run in any rolling hour.
	NftReconcilesPerHour = 30
	// nftReconcilesPerDay: the day window the shared statement also counts.
	nftReconcilesPerDay = 120
)

// ReasonNftReconcileBudget — the reason of a RATE_LIMITED `nft.reconcile`, with
// `retry_after` (seconds) in the details. Retryable: the outbox sends it again
// after the wait.
const ReasonNftReconcileBudget = "nft_reconcile_budget"

func nftReconcileBudgetRowKey(userID string) string { return "nft-reconcile:" + userID }

// NftReconcileBudgetRowKey is the caller_user_id the budget's rows carry, for
// the vanish that deletes them with the account.
func NftReconcileBudgetRowKey(userID string) string { return nftReconcileBudgetRowKey(userID) }

// AckNftReconcileBudgetSpent charges one reconcile to the account and reports
// true when it may go on; over budget it has answered RATE_LIMITED
// (`nft_reconcile_budget`) with `retry_after`, a host failure as one.
func AckNftReconcileBudgetSpent(userID string) bool {
	now := NowMillis()
	key := nftReconcileBudgetRowKey(userID)
	args := []interface{}{key, now, key, now - userLookupHourMs, NftReconcilesPerHour,
		key, now - userLookupDayMs, nftReconcilesPerDay}
	retryAfter, allowed, err := spendBudget(key, userLookupSpendSQL, args, userLookupHourLimitRow,
		[]interface{}{NftReconcilesPerHour}, nftReconcilesPerDay, now)
	return ackBudget("nft-reconcile: step:budget_failed", ReasonNftReconcileBudget, retryAfter, allowed, err)
}
