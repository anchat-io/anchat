package oramahost

// THE GIFT-CODE BUDGET.
//
// A gift code is 80 bits of Crockford base32: guessing one is not feasible, but
// the redeem call answers by name whether a code exists, is used up, expired or
// revoked, so nothing but a budget stops an account from trying codes for as
// long as it likes. The budget is per ACCOUNT and charges every attempt that
// reaches the lookup, an unknown code included (and a code that exists costs
// the same as one that does not, so the budget is no oracle). It is the lookups'
// table and statement under a key of its own (userlookups.go).
//
// An honest person types a code once or twice, and a mistyped one a few more
// times; ten tries an hour leaves that room and bounds a script to forty a day.
// Starting values, configuration, not protocol: change them here, in one place.
const (
	// GiftRedeemAttemptsPerHour: attempts an account may spend in any rolling hour.
	GiftRedeemAttemptsPerHour = 10
	// giftRedeemAttemptsPerDay: the day window the shared statement also counts.
	giftRedeemAttemptsPerDay = 40
)

// ReasonGiftBudget — the reason of a RATE_LIMITED gift redemption, with
// `retry_after` (seconds) in the details. Retryable: the person tries again later.
const ReasonGiftBudget = "gift_budget"

// giftBudgetRowKey: the budget lives in the lookup table under a key of its own,
// like the verify and block budgets (user ids are UUIDs, so no id spells the prefix).
func giftBudgetRowKey(userID string) string { return "gift:" + userID }

// GiftBudgetRowKey is the caller_user_id the gift budget's rows carry, for the
// vanish that deletes them with the account.
func GiftBudgetRowKey(userID string) string { return giftBudgetRowKey(userID) }

// AckGiftBudgetSpent charges one redemption attempt to the account and reports
// true when it may go on; over budget it has answered RATE_LIMITED with
// `retry_after`, a host failure as one. Call it after BeginWrite, so a send
// answered from the write's record costs nothing.
func AckGiftBudgetSpent(userID string) bool {
	now := NowMillis()
	key := giftBudgetRowKey(userID)
	args := []interface{}{key, now, key, now - userLookupHourMs, GiftRedeemAttemptsPerHour,
		key, now - userLookupDayMs, giftRedeemAttemptsPerDay}
	retryAfter, allowed, err := spendBudget(key, userLookupSpendSQL, args, userLookupHourLimitRow,
		[]interface{}{GiftRedeemAttemptsPerHour}, giftRedeemAttemptsPerDay, now)
	return ackBudget("subscription-gift-redeem: step:budget_failed", ReasonGiftBudget, retryAfter, allowed, err)
}
