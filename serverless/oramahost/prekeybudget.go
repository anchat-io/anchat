package oramahost

// THE PREKEY BUDGET.
//
// A `prekeys.fetch` that claims a one-time prekey spends one of the TARGET
// device's keys. Exhaustion is adversary-inducible: anyone with key
// access to an account (a DM request is enough) could empty its pools and push
// every new session to it onto the signed-prekey-only path. So a claim is
// charged, before it is made, to two windows:
//
//   - the PAIR: this caller on this account, every device and pool — "rate-
//     limited per requester". An honest sender claims one key per device
//     and pool of a contact when it opens a session, and again only when a
//     session is replaced: thirty an hour is room for an account of five devices
//     to be met in both pools three times over.
//   - the TARGET PART: everyone on this device's pool. A pool the attacker
//     reaches through several accounts still loses no more in an hour than it
//     can lose without falling below its low-water mark from full (msg: 100 to
//     20, call: 30 to 10, prekeyPools.json) — what is left is for the contacts
//     the device meets meanwhile, and the device is woken to refill it.
//
// Over either, the fetch is REFUSED by name (`prekey_budget` for the pair,
// `prekey_target_budget` for the device's pool), retryable with `retry_after`:
// never served without a key, which would be the very downgrade the budget
// exists to bound, and which the client could not tell from a pool that ran dry.
// The client waits the time out (outboxWait.ts) and fetches again.
//
// Starting values, configuration, not protocol: change them here, in one place.
const (
	// PrekeyClaimsPerPairHour: claims one caller may make on one account in any
	// rolling hour.
	PrekeyClaimsPerPairHour = 30
	// prekeyClaimsPerPairDay: the same pair in any rolling day.
	prekeyClaimsPerPairDay = 100
	// PrekeyClaimsPerMsgPoolHour / PerCallPoolHour: claims everyone together
	// may make on one device's pool in any rolling hour: the pool's target less
	// its low-water mark.
	PrekeyClaimsPerMsgPoolHour  = 80
	PrekeyClaimsPerCallPoolHour = 20
)

// The reasons of a RATE_LIMITED `prekeys.fetch`, with `retry_after` (seconds)
// in the details. Retryable: the sender fetches again after the wait.
const (
	ReasonPrekeyBudget       = "prekey_budget"
	ReasonPrekeyTargetBudget = "prekey_target_budget"
)

// prekeyPoolHourLimit is the target part's hourly figure for `pool`.
func prekeyPoolHourLimit(pool string) int {
	if pool == "call" {
		return PrekeyClaimsPerCallPoolHour
	}
	return PrekeyClaimsPerMsgPoolHour
}

// prekeySpendSQL: the pair's hour and day, the device pool's hour.
const prekeySpendSQL = pairInsertSQL + pairCountSQL + `
    AND ` + pairCountSQL + `
    AND ` + targetPartCountSQL

// prekeySpend is a claim by `caller` on `target`'s device and pool.
func prekeySpend(caller, target, deviceID, pool string) pairSpend {
	part := deviceID + "/" + pool
	return pairSpend{kind: "prekey", actor: caller, target: target, part: part, sql: prekeySpendSQL, windows: []pairWindow{
		{pairScopeSQL, []interface{}{"prekey", caller, target}, PrekeyClaimsPerPairHour, pairBudgetHourMs},
		{pairScopeSQL, []interface{}{"prekey", caller, target}, prekeyClaimsPerPairDay, pairBudgetDayMs},
		{targetPartScopeSQL, []interface{}{"prekey", target, part}, prekeyPoolHourLimit(pool), pairBudgetHourMs},
	}}
}

// prekeyReasons names each window of prekeySpend, in its order.
var prekeyReasons = []string{ReasonPrekeyBudget, ReasonPrekeyBudget, ReasonPrekeyTargetBudget}

// AckPrekeyBudgetSpent charges one one-time-prekey claim and reports true when
// the fetch may claim; otherwise it has answered (RATE_LIMITED with the reason
// and `retry_after`, or a host failure). Call it after the checks that cost
// nothing and before the claim: a fetch that reads the signed prekey alone
// (`claim_one_time: false`) spends no key and is not charged.
func AckPrekeyBudgetSpent(caller, target, deviceID, pool string) bool {
	refusal, err := prekeySpend(caller, target, deviceID, pool).spend(NowMillis())
	return ackPairSpend("prekeys-fetch: step:budget_failed", prekeyReasons, refusal, err)
}
