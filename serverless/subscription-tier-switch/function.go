// subscription-tier-switch — handler for the `subscription.tier-switch` op.
//
// THE DEVELOPMENT NAMESPACE ONLY. The owner sets his own account's tier (Free,
// Premium or VIP for 1 to 30 days) from the development build, to test the
// tier gates on the development namespace. It is a self-grant — the class of the
// deleted `subscription-create`, which handed anyone VIP — so the one line of
// defence is that this function exists on no other namespace:
// serverless/development-only.json names it, scripts/deploy-all-functions.mjs
// refuses to send it anywhere else (`pnpm deploy:function` included), and
// scripts/deploy-guard.mjs names it as a finding on any other namespace that
// holds it. Never deployed to any other namespace.
//
// It sets the account's TEST TIER (oramahost/tieroverride.go, migration 0311):
// while it holds it decides the account's tier, above every entitlement line and
// the NFT — a FREE test tier beside an App Store VIP line is FREE (
// the switch used to write an ADMIN line, and the max of the lines kept the
// store's VIP). No line is written, ended or stacked on: the store's lines stay
// the store's, a payment's its own. CLEAR ends the test tier, and the tier is the
// max of the lines and the NFT again.
//
// In ONE client write, keyed on the outbox row's
// nonce:
//
//   - the account's `tier_overrides` row is set: FREE until cleared, PREMIUM or
//     VIP until `days` from now, or no tier (CLEAR); stamped with the event's seq;
//   - ONE event on the account's home topic, `subscription.test_tier`, carrying
//     the row as the commit wrote it (user_id, tier, until, updated_at,
//     server_seq), so the account's devices decide the same tier;
//   - `user.tier_changed` on the feed of every account related to this one and
//     on its own: they cached its tier for five minutes and nothing
//     else tells them it moved.
//
// Answers `{ tier, until }` (until null for FREE and CLEAR) with its seq.
package main

import (
	"fmt"

	oh "anchat/serverless/oramahost"
)

type request struct {
	// FREE, PREMIUM or VIP: the test tier. CLEAR: no test tier.
	Tier string `json:"tier"`
	// Days a PREMIUM or VIP test tier lasts, 1..30; none (0) for FREE and CLEAR.
	Days int `json:"days"`
	// The outbox row's idempotency key (OutboxFlusher mirrors it here).
	Nonce string `json:"nonce"`
}

// The most a switch grants: a test tier, never a standing one.
const maxDays = 30

// The event's payload: the account's test-tier row as the commit wrote it.
const testTierRow = `json_object('user_id', o.user_id, 'tier', o.tier, 'until', o.until, 'updated_at', o.updated_at)`

const testTierFrom = `FROM tier_overrides o WHERE o.user_id = ?`

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	switch req.Tier {
	case "FREE", "CLEAR":
		if req.Days != 0 {
			oh.AckError("VALIDATION_FAILED", req.Tier+" takes no days", false)
			return
		}
	case "PREMIUM", "VIP":
		if req.Days < 1 || req.Days > maxDays {
			oh.AckError("VALIDATION_FAILED", fmt.Sprintf("days must be 1 to %d", maxDays), false)
			return
		}
	default:
		oh.AckError("VALIDATION_FAILED", "tier must be FREE, PREMIUM, VIP or CLEAR", false)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	w, done := oh.BeginWrite("subscription.tier-switch", caller, req.Nonce, struct {
		Tier string `json:"tier"`
		Days int    `json:"days"`
	}{req.Tier, req.Days})
	if done {
		return
	}

	// The end of a PREMIUM or VIP test tier, in the form every tier read compares
	// it in (`until > datetime('now')`): the ISO form sorts after it on the same
	// day, and a tier ended "now" in it would hold until midnight.
	var tier, until interface{}
	if req.Tier != "CLEAR" {
		tier = req.Tier
	}
	if req.Days > 0 {
		var ends []struct {
			E string `json:"e"`
		}
		if !oh.DBQueryInto(`SELECT datetime('now', ?) AS e`,
			[]interface{}{fmt.Sprintf("+%d days", req.Days)}, &ends) ||
			len(ends) != 1 || ends[0].E == "" {
			oh.AckError("STORAGE_ERROR", "could not compute when the test tier ends", true)
			return
		}
		until = ends[0].E
	}
	now := oh.NowIso()
	home := "user/" + caller + "/account"

	// No guard: a switch always applies, so its statement needs no Applied().
	change := []oh.DBOp{
		oh.Exec(
			`INSERT INTO tier_overrides (user_id, tier, until, updated_at, server_seq)
			 VALUES (?, ?, ?, ?, `+oh.SeqRefSQL()+`)
			 ON CONFLICT(user_id) DO UPDATE SET
			   tier = excluded.tier, until = excluded.until,
			   updated_at = excluded.updated_at, server_seq = excluded.server_seq`,
			caller, tier, until, now, home,
		),
	}

	w.Commit(oh.Write{
		Home:   home,
		Change: change,
		Event: w.EventFrom(home, "subscription.test_tier", testTierRow, testTierFrom,
			[]interface{}{caller}, map[string]string{"user_id": caller, "tier": req.Tier},
			oh.StampServerSeq),
		Owe: w.OweTierChanged(home, caller),
	}, oh.Done(map[string]interface{}{"tier": req.Tier, "until": until}), oh.Unguarded())
	oh.LogInfo(fmt.Sprintf("subscription-tier-switch: test tier %s for %d days asked", req.Tier, req.Days))
}
