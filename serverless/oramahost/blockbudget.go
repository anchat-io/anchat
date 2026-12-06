package oramahost

// THE BLOCK BUDGET.
//
// A block is one row per pair and its memory one decision row per pair, so a
// loop of block/unblock no longer grows anything. What an account can still do
// on purpose is block many DISTINCT targets, each a row and a decision of its
// own, and write the blocks topic's events as fast as it can send. The control
// is the lookups' budget, per OWNER (userlookups.go): the same table, the same
// one-statement count-and-record, a key of its own.
//
// The figures come from what a person does. Clearing spam is the heavy case:
// blocking a dozen or two accounts in one sitting, a few unblocks beside them.
// Forty changes an hour leaves that room twice over and is a ceiling no sitting
// reaches; two hundred a day is far above any day of use and still bounds a
// script that blocks every account it can find to two hundred rows a day.
// Starting values, configuration, not protocol: change them here, in one place.
const (
	// BlockChangesPerHour: blocks and unblocks (every kind) an owner may send in
	// any rolling hour.
	BlockChangesPerHour = 40
	// blockChangesPerDay: the day window the shared statement also counts.
	blockChangesPerDay = 200
)

// ReasonBlockBudget — the reason of a RATE_LIMITED block change, with
// `retry_after` (seconds) in the details. Retryable: the outbox keeps the change
// and sends it again later.
const ReasonBlockBudget = "block_budget"

// blockBudgetRowKey: the budget lives in the lookup table under a key of its
// own, like the verify budget (user ids are UUIDs, so no id spells the prefix).
func blockBudgetRowKey(owner string) string { return "block:" + owner }

// BlockBudgetRowKey is the caller_user_id the block budget's rows carry, for the
// vanish that deletes them with the account.
func BlockBudgetRowKey(owner string) string { return blockBudgetRowKey(owner) }

// AckBlockBudgetSpent charges one block or unblock to the owner and reports true
// when the change may go on; over budget it has answered RATE_LIMITED with
// `retry_after`, a host failure as one. Call it after BeginWrite, so a send
// answered from the write's record costs nothing.
func AckBlockBudgetSpent(owner string) bool {
	now := NowMillis()
	key := blockBudgetRowKey(owner)
	args := []interface{}{key, now, key, now - userLookupHourMs, BlockChangesPerHour,
		key, now - userLookupDayMs, blockChangesPerDay}
	retryAfter, allowed, err := spendBudget(key, userLookupSpendSQL, args, userLookupHourLimitRow,
		[]interface{}{BlockChangesPerHour}, blockChangesPerDay, now)
	return ackBudget("block: step:budget_failed", ReasonBlockBudget, retryAfter, allowed, err)
}
