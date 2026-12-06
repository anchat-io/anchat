//go:build !wasip1

// Mail nobody took in 30 days goes, a batch at a time.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestPrune_dropsMailPastTheKeepInBatches(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = 1790000000000
	oh.Host.TxResults = []string{
		`{"committed":true,"results":[{"kind":"exec","rows_affected":500}]}`,
		`{"committed":true,"results":[{"kind":"exec","rows_affected":1}]}`,
	}
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"rows":501`) || !strings.Contains(out, `"batches":2`) || !strings.Contains(out, `"stopped_by":"drained"`) {
		t.Fatalf("pruned in two batches; got %s", out)
	}
	ops := oh.CommitWith(t, "DELETE FROM device_mail")
	// MUTATION: another age — mail kept past the bodies it could matter to; or
	// the bound dropped.
	if sql := oh.SQLOf(ops, "DELETE FROM device_mail"); sql != pruneSQL || !strings.Contains(sql, "LIMIT ?") ||
		ops[0].Args[0].(float64) != float64(1790000000000-30*86400000) || ops[0].Args[1].(float64) != oh.PruneBatchRows {
		t.Fatalf("the 30-day keep, a batch at a time; got %s %v", sql, ops[0].Args)
	}
	if !strings.Contains(strings.Join(oh.Host.Logs, "\n"), "prune-device-mail pass=device_mail rows=501 batches=2 stopped_by=drained") {
		t.Fatalf("the line; logs %v", oh.Host.Logs)
	}
}
