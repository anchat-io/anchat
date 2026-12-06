// mailbox-rings-off — handler for the `mailbox.rings-off` op.
//
// "Calls off" is the account's own setting (its sealed record `calls-off`),
// and the server must refuse a ring to it without learning who rings: so the
// flag is held on each of the account's MAILBOXES (`rings_off`), where a ring
// lands. `{ off: bool }` sets it on every mailbox of the caller's
// account; a mailbox registered later copies it from its siblings
// (mailbox-register). Every device re-asserts the record's value on serve, so a
// lost call heals. Idempotent; last one wins (the router runs it in order, the
// outbox orders it per account).
//
// Refused by name: VALIDATION_FAILED `off`, RATE_LIMITED `rings_off_budget`
// (120 an hour, 1000 a day).
package main

import (
	oh "anchat/serverless/oramahost"
)

// setRingsOffSQL sets the flag on every mailbox of the account.
const setRingsOffSQL = `UPDATE mailboxes SET rings_off = ? WHERE user_id = ? AND rings_off <> ?`

type request struct {
	Off *bool `json:"off"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	if req.Off == nil {
		oh.AckReason("VALIDATION_FAILED", "off", false, nil)
		return
	}
	if _, ok := oh.RequireOwnActiveDevice(caller); !ok {
		return
	}
	if !oh.AckRingsOffBudgetSpent(caller) {
		return
	}
	flag := 0
	if *req.Off {
		flag = 1
	}
	if _, err := oh.DBTransaction([]oh.DBOp{oh.Exec(setRingsOffSQL, flag, caller, flag)}); err != nil {
		oh.AckDBError("mailbox-rings-off: step:update", err)
		return
	}
	oh.AckOk(map[string]interface{}{})
}
