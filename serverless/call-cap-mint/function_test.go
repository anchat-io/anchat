//go:build !wasip1

// call-cap.mint's budget: one
// batch charged to the caller's DEVICE, three a day; nothing stored of a cap.
// The TURN caps' own budget, two a day, answered beside it.
package main

import (
	"fmt"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const clock = int64(1_900_000_000_000)

func spend(units int) string {
	return fmt.Sprintf(`{"committed":true,"results":[{"rows_affected":0},{"rows_affected":%d}]}`, units)
}

// standing scripts the call-cap budget's answer (units recorded), and the TURN
// caps' when given.
func standing(units int, turn ...int) {
	oh.CallerOfDevice()
	oh.Host.ClockMs = clock
	oh.Host.TxResults = []string{spend(units)}
	for _, u := range turn {
		oh.Host.TxResults = append(oh.Host.TxResults, spend(u))
	}
}

func TestMint_chargesOneBatchToTheDeviceAndStoresNothingElse(t *testing.T) {
	standing(1, 1)
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"turn_caps":true`) {
		t.Fatalf("allowed, TURN caps too: %s", out)
	}
	budget := oh.CommitWith(t, "WITH RECURSIVE unit")
	// MUTATION: the budget per account — five devices share two batches; or
	// per nothing — a device mints without end.
	if got := oh.ArgsOf(budget, "WITH RECURSIVE"); !strings.HasPrefix(got, "[[1 ccapmint:user-1:ios-a ") {
		t.Fatalf("one unit on the device's key: %s", got)
	}
	for _, raw := range oh.Host.TxOps {
		// MUTATION: a cap recorded beside the account.
		if strings.Contains(raw, "c1.pool.") || strings.Contains(raw, "group_call") {
			t.Fatalf("nothing of a cap stored: %s", raw)
		}
	}
}

func TestMint_overBudgetIsRateLimited(t *testing.T) {
	standing(0)
	oh.Host.QueryResults = append(oh.Host.QueryResults, `{"rows":[]}`)
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"code":"RATE_LIMITED"`) || !strings.Contains(out, `"reason":"call_cap_budget"`) ||
		!strings.Contains(out, `"retry_after"`) {
		t.Fatalf("refused by name: %s", out)
	}
}

func TestMint_needsAFinishedCaller(t *testing.T) {
	oh.ResetHost()
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"ok":false`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("no caller, no budget spent: %s", out)
	}
}

// Three call-cap batches a day (the 24 h caps serve a join
// for 11 h each), two of TURN caps — each on its own key.
func TestMint_theTwoBudgetsAreTheirOwn(t *testing.T) {
	if oh.CallCapBatchesPerDay != 3 || oh.TurnCapBatchesPerDay != 2 || oh.CallCapTTLSeconds != 24*3600 {
		t.Fatalf("3 call-cap batches, 2 TURN-cap batches, 24 h caps: %d %d %d",
			oh.CallCapBatchesPerDay, oh.TurnCapBatchesPerDay, oh.CallCapTTLSeconds)
	}
	// MUTATION: 24 h caps with two batches — a 24 h cap serves a join for
	// CallCapJoinMinSeconds less, so two batches leave hours of a day with none.
	if covered := oh.CallCapBatchesPerDay * (oh.CallCapTTLSeconds - oh.CallCapJoinMinSeconds); covered < 24*3600 {
		t.Fatalf("the batches of a day cover %d s of it", covered)
	}
	standing(1, 1)
	oh.RunMain(t, main, `{}`)
	var keys []string
	for _, raw := range oh.Host.TxOps {
		if strings.Contains(raw, "WITH RECURSIVE") {
			keys = append(keys, raw)
		}
	}
	// MUTATION: the TURN caps on the call caps' key — a third call-cap batch
	// brings TURN caps, and D6's bound is gone.
	if len(keys) != 2 || !strings.Contains(keys[0], "ccapmint:user-1:ios-a") || !strings.Contains(keys[1], "tcapmint:user-1:ios-a") {
		t.Fatalf("two budgets, two keys: %v", keys)
	}
}

func TestMint_aSpentTurnBudgetWithholdsTheTurnCapsByName(t *testing.T) {
	standing(1, 0)
	oh.Host.QueryResults = append(oh.Host.QueryResults, `{"rows":[]}`)
	out := oh.RunMain(t, main, `{}`)
	// MUTATION: the call caps refused with it, or the TURN caps given anyway.
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"turn_caps":false`) ||
		!strings.Contains(out, `"reason":"turn_cap_mint_budget"`) || !strings.Contains(out, `"retry_after"`) {
		t.Fatalf("the call caps go, the TURN caps withheld by name: %s", out)
	}
}

func TestMint_anUnreadTurnBudgetIsItsOwnFact(t *testing.T) {
	standing(1) // the TURN budget's commit is not scripted: it fails
	out := oh.RunMain(t, main, `{}`)
	// MUTATION: a failed read taken for "spent" (retry_after) or for "allowed".
	if !strings.Contains(out, `"turn_caps":false`) || !strings.Contains(out, `"reason":"turn_cap_budget_unread"`) ||
		strings.Contains(out, "retry_after") {
		t.Fatalf("withheld as unread, by name: %s", out)
	}
}
