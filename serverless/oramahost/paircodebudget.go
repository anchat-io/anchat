package oramahost

// THE PAIR-CODE BUDGET.
//
// The device draws its pair code and the server stores its tag; a code another
// account holds is answered `invite_code_taken` by name. That answer is the
// existence of a secret the lookup budget protects (a pair code finds its
// account at 50 lookup tokens a day): with no budget on the WRITE, a script
// sorted the ~1.07e9 codes into held and free for nothing, then spent its
// tokens only on held ones. Every write that sets a code is charged here — a
// rotation and `user-settings.update` naming `invite_code` — taken or not, so
// the answer costs the same either way and the budget is no oracle.
//
// An honest device sets a code when Invite Only is turned on or the person asks
// for a new one, and draws again on the rare `invite_code_taken`; ten an hour
// leaves that room and bounds a script to thirty probes a day. Starting values,
// configuration, not protocol: change them here, in one place. The rows are the
// lookups' table and statement under a key of their own (userlookups.go).
const (
	// PairCodeWritesPerHour: code-setting writes an account may send in any rolling hour.
	PairCodeWritesPerHour = 10
	pairCodeWritesPerDay  = 30
)

// ReasonPairCodeBudget — the reason of a RATE_LIMITED code write, with
// `retry_after` (seconds) in the details. Retryable: the outbox keeps the write
// and sends it again later.
const ReasonPairCodeBudget = "pair_code_budget"

// pairCodeRowKey: user ids are UUIDs, so no id spells the prefix.
func pairCodeRowKey(userID string) string { return "pair-code:" + userID }

// PairCodeBudgetRowKey is the caller_user_id the budget's rows carry, for the
// vanish that deletes them with the account.
func PairCodeBudgetRowKey(userID string) string { return pairCodeRowKey(userID) }

// AckPairCodeBudgetSpent charges one code-setting write to the account and
// reports true when it may go on; over budget it has answered RATE_LIMITED with
// `retry_after`, a host failure as one. Call it after BeginWrite, so a send
// answered from the write's record costs nothing, and before the commit that
// can answer `invite_code_taken`.
func AckPairCodeBudgetSpent(userID, context string) bool {
	return ackContactBudget(pairCodeRowKey(userID), PairCodeWritesPerHour, pairCodeWritesPerDay,
		context+": step:budget_failed", ReasonPairCodeBudget)
}
