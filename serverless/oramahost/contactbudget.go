package oramahost

// THE CONTACT BUDGETS.
//
// A group invitation and a join request each reach another person: a row in
// their inbox and, while their app is closed, a push. Neither had a budget, so
// one account re-invited a person to a group, or asked to join a group again
// and again, and every round pushed — the victim's phone, or every admin's. (A
// DM request has no server row: its budget is the intro tokens it
// spends, a daily batch.) A budget per ACCOUNT, charged after the write's record is read (a
// send answered from its record costs nothing) and before anything else is
// read. They are the lookups' table and statement under keys of their own
// (userlookups.go), as the verify, block, gift and friend-invite budgets are.
//
// An honest person sends a handful of invitations and requests in an hour; these leave that room and bound a script. Starting values,
// configuration, not protocol: change them here, in one place.
const (
	// GroupInvitesPerHour: admissions (`participant.add`, each naming up to
	// MaxInviteesPerAdmission people) an account may send in any rolling hour.
	GroupInvitesPerHour = 30
	groupInvitesPerDay  = 120
	// JoinRequestsPerHour: join requests an account may send in any rolling hour.
	JoinRequestsPerHour = 20
	joinRequestsPerDay  = 60
)

// Reasons of a RATE_LIMITED contact write, with `retry_after` (seconds) in the
// details. Retryable: the outbox keeps the write and sends it again later.
const (
	ReasonGroupInviteBudget = "group_invite_budget"
	ReasonJoinRequestBudget = "join_request_budget"
)

// The keys the budgets' rows carry: a prefix on the account's id (user ids
// are UUIDs, so no id spells one).
func groupInviteRowKey(id string) string { return "group-invite:" + id }
func joinRequestRowKey(id string) string { return "join-request:" + id }

// ContactBudgetRowKeys are the caller_user_id the two budgets' rows carry,
// for the vanish that deletes them with the account.
func ContactBudgetRowKeys(id string) (groupInvite, joinRequest string) {
	return groupInviteRowKey(id), joinRequestRowKey(id)
}

// AckGroupInviteBudgetSpent charges one admission to the account and reports
// true when it may go on; over budget it has answered RATE_LIMITED with
// `retry_after`, a host failure as one. Call it after BeginWrite.
func AckGroupInviteBudgetSpent(id string) bool {
	return ackContactBudget(groupInviteRowKey(id), GroupInvitesPerHour, groupInvitesPerDay,
		"participant-add: step:budget_failed", ReasonGroupInviteBudget)
}

// AckJoinRequestBudgetSpent is the same for one join request.
func AckJoinRequestBudgetSpent(id string) bool {
	return ackContactBudget(joinRequestRowKey(id), JoinRequestsPerHour, joinRequestsPerDay,
		"join-request-create: step:budget_failed", ReasonJoinRequestBudget)
}

func ackContactBudget(key string, hour, day int, context, reason string) bool {
	now := NowMillis()
	args := []interface{}{key, now, key, now - userLookupHourMs, hour,
		key, now - userLookupDayMs, day}
	retryAfter, allowed, err := spendBudget(key, userLookupSpendSQL, args, userLookupHourLimitRow,
		[]interface{}{hour}, day, now)
	return ackBudget(context, reason, retryAfter, allowed, err)
}
