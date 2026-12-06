// call-cap-mint — the budget of the `call-cap.mint` op (TURN caps).
//
// A group call's seat ops run on call caps: pooled, concealed capabilities a
// device draws from a store of its own, one per call, so no op of a call
// carries the account. A capability opens the function that minted it, so the
// ROUTER mints them (rpc-router: a batch of eight `c1.pool.<random>` caps,
// concealed, for 24 hours) — on the device's credential socket, after this
// function has said yes. It only spends the device's budget (three batches a
// day: RATE_LIMITED `call_cap_budget`, with `retry_after`) and stores nothing:
// no cap id, no resource, nothing that could tie a cap to the account.
//
// THE TURN CAPS. With the batch the router mints four TURN caps
// (`t1.pool.<random>`), the only sockets TURN credentials are minted on, while
// the device's TURN-cap budget allows (two batches a day, apart from the call
// caps' three: 2 × 4 caps × 16 credentials = about 120 calls a day). This
// function spends that budget too and answers whether the router may mint
// them: `turn_caps: true`, or `false` with `turn_caps_withheld` (the reason and,
// for a spent budget, `retry_after`). A TURN budget that could not be read
// withholds them by its own name, never as "spent", and the call caps still go.
//
// Account-plane: a finished caller, its device active.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct{}

// reasonTurnBudgetUnread: the TURN-cap budget could not be read or written;
// the batch goes without TURN caps, retryable.
const reasonTurnBudgetUnread = "turn_cap_budget_unread"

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
	device, ok := oh.RequireOwnActiveDevice(caller)
	if !ok {
		return
	}
	if !oh.AckCallCapMintBudgetSpent(caller, device) {
		return
	}
	retryAfter, allowed, err := oh.SpendTurnCapBatch(caller, device)
	switch {
	case err != nil:
		oh.LogError("call-cap-mint: step:turn_budget_failed")
		oh.AckOk(map[string]interface{}{"ok": true, "turn_caps": false,
			"turn_caps_withheld": map[string]interface{}{"reason": reasonTurnBudgetUnread, "retryable": true}})
	case !allowed:
		oh.AckOk(map[string]interface{}{"ok": true, "turn_caps": false,
			"turn_caps_withheld": map[string]interface{}{"reason": oh.ReasonTurnCapsWithheld, "retry_after": retryAfter}})
	default:
		oh.AckOk(map[string]interface{}{"ok": true, "turn_caps": true})
	}
}
