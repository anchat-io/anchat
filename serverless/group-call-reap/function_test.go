//go:build !wasip1

// group-call-reap: one commit, the builder's, counts in
// the log and the answer, a failure answered as one.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const clock = int64(1_800_000_000_000)

func TestReap_oneCommitAndItsCounts(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = clock
	ops, r := oh.GroupCallReapOps(clock / 1000)
	results := make([]string, len(ops))
	for i := range results {
		results[i] = `{"rows_affected":0}`
	}
	results[r.Missed] = `{"rows_affected":2}`
	results[r.Silent] = `{"rows_affected":1}`
	results[r.Ended] = `{"rows_affected":1}`
	oh.Host.TxResults = []string{`{"committed":true,"results":[` + strings.Join(results, ",") + `]}`}
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"missed":2`) || !strings.Contains(out, `"silent":1`) || !strings.Contains(out, `"ended":1`) {
		t.Fatalf("the counts: %s", out)
	}
	want, _ := json.Marshal(ops)
	if got := string(oh.LastTxOps(t)); got != string(want) {
		t.Fatalf("the builder's commit:\n%s", got)
	}
	if len(oh.Host.Logs) != 1 || !strings.Contains(oh.Host.Logs[0], "missed=2 silent=1") {
		t.Fatalf("one line of counts: %v", oh.Host.Logs)
	}
}

func TestReap_aFailedCommitIsNotNothingToDo(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = clock
	out := oh.RunMain(t, main, `{}`)
	// MUTATION: a failed commit answered ok with zero counts.
	if !strings.Contains(out, `"ok":false`) {
		t.Fatalf("a failure: %s", out)
	}
}
