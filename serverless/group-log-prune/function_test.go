//go:build !wasip1

package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// The prune cron runs every pass (oramahost GlogPrunePasses; their SQL is
// held in oramahost's tests and on a real SQLite by glog-sql.test.ts), and
// none of them deletes a log row.
func TestPrune_runsEveryPassAndDropsNoLog(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = 1_763_380_800_000
	for range oh.GlogPrunePasses(oh.Host.ClockMs) {
		oh.Host.TxResults = append(oh.Host.TxResults, oh.TxAuto)
	}
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"ok":true`) || len(oh.Host.TxOps) != len(oh.GlogPrunePasses(oh.Host.ClockMs)) {
		t.Fatalf("every pass commits once: %d commits, %s", len(oh.Host.TxOps), out)
	}
	for _, ops := range oh.Host.TxOps {
		// MUTATION: a drop of idle or ended logs back in the run.
		if strings.Contains(ops, "DELETE FROM group_logs") {
			t.Fatalf("the prune deletes no log: %s", ops)
		}
	}
}
