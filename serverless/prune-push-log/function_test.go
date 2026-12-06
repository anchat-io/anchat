//go:build !wasip1

// The push ledgers go once nothing reads them: the three
// delivery ledgers at 7 days, push_quiet past its 60 s window, a reminder claim
// once its subscription can no longer be reminded.
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const clock = int64(1790000000000)

func TestPrune_everyLedgerIsAPassOfItsOwnWithItsOwnCutoff(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = clock
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto, oh.TxAuto, oh.TxAuto}

	out := oh.RunMain(t, main, `{}`)

	want := map[string]int64{
		"DELETE FROM push_log":                  clock - ledgerKeepMs,
		"DELETE FROM request_push_log":          clock - ledgerKeepMs,
		"DELETE FROM push_quiet":                clock - quietKeepMs,
		"DELETE FROM subscription_reminder_log": clock - reminderKeepMs,
	}
	for frag, cutoff := range want {
		ops := oh.CommitWith(t, frag)
		// MUTATION: a ledger left out — it grows for good; or another's cutoff.
		if len(ops) != 1 || ops[0].Args[0].(float64) != float64(cutoff) || !strings.Contains(ops[0].SQL, "LIMIT ?") {
			t.Fatalf("%s: one bounded statement at its cutoff; got %v", frag, ops)
		}
	}
	for _, name := range []string{"push_log", "request_push_log", "push_quiet", "subscription_reminder_log"} {
		if !strings.Contains(out, `"`+name+`":{`) || !strings.Contains(strings.Join(oh.Host.Logs, "\n"), "prune-push-log pass="+name+" ") {
			t.Fatalf("%s answered and logged; got %s logs %v", name, out, oh.Host.Logs)
		}
	}
	// MUTATION: the quiet window kept shorter than the reader's — a row
	// deleted inside soundQuietWindowMs (60 s) makes a second sound.
	if quietKeepMs <= 60_000 {
		t.Fatalf("push_quiet is kept past its 60 s window: %d", quietKeepMs)
	}
}

func TestPrune_aPassThatFailedDoesNotStopTheOthersAndIsTheAnswer(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = clock
	oh.Host.TxResults = []string{
		`{"committed":false,"failed_index":0,"results":[{"kind":"exec","error":"database is locked"}]}`,
		oh.TxAuto, oh.TxAuto, oh.TxAuto,
	}
	out := oh.RunMain(t, main, `{}`)
	// MUTATION: the first failure ends the run — the other ledgers wait on one
	// table's trouble; or the run is acked ok.
	if len(oh.Host.TxOps) != 4 || strings.Contains(out, `"ok":true`) {
		t.Fatalf("every pass ran, the run is an error; got %d commits, %s", len(oh.Host.TxOps), out)
	}
}

func TestPrune_aRunOutOfTimeStopsAtItsDeadline(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = clock
	// The run's end is 55 s (60 s timeout, 5 s reserve), and a batch starts
	// only if its worst case (15 s) ends by then: the last start is at 40 s.
	// Each full batch here takes 20 s: they start at 0, 20 and 40 s; the
	// fourth, at 60 s, does not — nor does any batch of the passes after.
	oh.Host.TxTakesMs = 20_000
	full := `{"committed":true,"results":[{"kind":"exec","rows_affected":500}]}`
	oh.Host.TxResults = []string{full, full, full, full}

	out := oh.RunMain(t, main, `{}`)

	// MUTATION: a deadline per pass — each pass starts its own 40 s and the
	// run outlives its timeout.
	if len(oh.Host.TxOps) != 3 || !strings.Contains(out, `"push_log":{"batches":3,"bytes":null,"rows":1500,"stopped_by":"budget"}`) ||
		!strings.Contains(out, `"push_quiet":{"batches":0,"bytes":null,"rows":0,"stopped_by":"budget"}`) {
		t.Fatalf("three batches, then every pass out of time; got %d commits, %s", len(oh.Host.TxOps), out)
	}
}

// The statements, for tests/specs/prune-push-log-sql to EXECUTE against a real
// SQLite (tests/vectors/prune-push-log-ops.json). Each binds (cutoff, batch size).
// WRITE_PRUNE_PUSH_VECTORS=1 go test -count=1 -run TestPrune_vector .
func TestPrune_vector(t *testing.T) {
	var v []map[string]string
	for _, p := range []oh.PrunePass{pushLogPass(clock), requestPushLogPass(clock),
		pushQuietPass(clock), reminderLogPass(clock)} {
		v = append(v, map[string]string{"name": p.Name, "sql": p.Batch[0]})
	}
	out, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "prune-push-log-ops.json")
	if os.Getenv("WRITE_PRUNE_PUSH_VECTORS") == "1" {
		if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vector: %v", err)
	}
	if string(want) != string(out)+"\n" {
		t.Fatal("the statements changed: WRITE_PRUNE_PUSH_VECTORS=1 go test -count=1 -run TestPrune_vector .")
	}
}
