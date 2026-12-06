//go:build !wasip1

// Records older than the outbox's retry window go, a batch at a time.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestPrune_dropsRecordsPastTheWindowInBatches(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = 1790000000000
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto}
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"idempotency_log":{`) || !strings.Contains(out, `"stopped_by":"drained"`) {
		t.Fatalf("drained; got %s", out)
	}
	ops := oh.CommitWith(t, "DELETE FROM idempotency_log")
	// MUTATION: the window shortened (a retry inside it answered as new), or
	// the bound dropped.
	if ops[0].SQL != deleteBatchSQL || !strings.Contains(ops[0].SQL, "LIMIT ?") ||
		ops[0].Args[0].(float64) != float64(1790000000000-30*24*60*60*1000) {
		t.Fatalf("30 days, a batch at a time; got %s %v", ops[0].SQL, ops[0].Args)
	}
	if !strings.Contains(strings.Join(oh.Host.Logs, "\n"), "prune-idempotency-log pass=idempotency_log rows=1 batches=1 stopped_by=drained") {
		t.Fatalf("the line; logs %v", oh.Host.Logs)
	}
}

func TestPrune_aFailedBatchIsAnErrorNeverAQuietRun(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = 1790000000000
	oh.Host.TxResults = []string{`{"committed":false,"failed_index":0,"results":[{"kind":"exec","error":"database is locked"}]}`}
	out := oh.RunMain(t, main, `{}`)
	// MUTATION: a failed delete acked as `rows: 0`.
	if strings.Contains(out, `"ok":true`) || !strings.Contains(strings.Join(oh.Host.Logs, "\n"), "stopped_by=error") {
		t.Fatalf("an error, said; got %s logs %v", out, oh.Host.Logs)
	}
}

// The pair budgets (who rang whom, whose prekeys who claimed) are
// kept no longer than the day their longest window counts.
func TestPrune_dropsPairBudgetsPastTheirLongestWindow(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = 1790000000000
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto}
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"pair_budgets":{`) {
		t.Fatalf("its own pass; got %s", out)
	}
	ops := oh.CommitWith(t, "DELETE FROM pair_budgets")
	// MUTATION: no pass — a pair that never spends again keeps its relation for good.
	if ops[0].SQL != oh.PairBudgetsPruneSQL || ops[0].Args[0].(float64) != float64(1790000000000-24*60*60*1000) {
		t.Fatalf("a day, a batch at a time; got %s %v", ops[0].SQL, ops[0].Args)
	}
}
