package oramahost

// THE GROUP CREATION BUDGET. A public group's creation writes its row, its
// archive, its genesis and a fan-out, and a create-and-delete loop leaves
// tombstones and events behind each round. An account may create
// GroupCreatesPerHour in any rolling hour and groupCreatesPerDay in a day, on the
// contact budgets' table and statement (contactbudget.go), every tier alike. An
// honest person creates a handful in a year. Configuration, in one place.
const (
	GroupCreatesPerHour = 10
	groupCreatesPerDay  = 20
)

// ReasonGroupCreateBudget is the refusal of a creation over budget: CONFLICT,
// final, with `retry_after` (seconds) in the details. Final, not RATE_LIMITED: a
// creation held back for an hour would stand in the creator's list as a group
// nobody else can see; refused, it is taken back and the person is told, and
// creates it again later. GroupCreateBudgetMessage is what builds without its
// own text print.
const (
	ReasonGroupCreateBudget  = "group_create_budget"
	GroupCreateBudgetMessage = "You've created many groups in a short time. Try again later."
)

func groupCreateRowKey(id string) string { return "group-create:" + id }

// GroupCreateBudgetRowKey is the caller_user_id the budget's rows carry, for the
// vanish that deletes them with the account.
func GroupCreateBudgetRowKey(id string) string { return groupCreateRowKey(id) }

// AckGroupCreateBudgetSpent charges one public group creation to the account and
// reports true when it may go on; over budget it has answered the final CONFLICT
// above with `retry_after`, a host failure as one. Call it after BeginWrite (a
// creation answered from its record costs nothing).
func AckGroupCreateBudgetSpent(id string) bool {
	key := groupCreateRowKey(id)
	now := NowMillis()
	args := []interface{}{key, now, key, now - userLookupHourMs, GroupCreatesPerHour,
		key, now - userLookupDayMs, groupCreatesPerDay}
	retryAfter, allowed, err := spendBudget(key, userLookupSpendSQL, args, userLookupHourLimitRow,
		[]interface{}{GroupCreatesPerHour}, groupCreatesPerDay, now)
	if err != nil {
		AckDBError("conversation-create-group: step:budget_failed", err)
		return false
	}
	if !allowed {
		AckErrorWithDetails("CONFLICT", GroupCreateBudgetMessage, false,
			map[string]interface{}{"reason": ReasonGroupCreateBudget, "retry_after": retryAfter})
		return false
	}
	return true
}
